/**
 * Authentication (Better Auth).
 *
 * Users, sessions and accounts are stored in our Postgres database.
 * The browser sends auth requests to the web's own address (/api/auth/...) and
 * Next.js forwards them to the api, so the session cookie is the site's own cookie.
 */
import { CLIENT_IP_HEADER } from "./client-ip";
import { trackBackground } from "./background";
import { NAME_MAX, normalizeDisplayName } from "./display-name";
import { clearLoginFailures, loginLocked, recordLoginFailure } from "./login-throttle";
import { betterAuth } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { PRIVACY_POLICY_VERSION } from "@detectline/shared";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { twoFactor } from "better-auth/plugins";
import { db } from "./db/client";
import * as schema from "./db/schema";
import { user } from "./db/auth-schema";
import { env } from "./env";
import { eq } from "drizzle-orm";
import {
  sendChangeEmailConfirmation,
  sendExistingAccountEmail,
  sendPasswordChangedEmail,
  sendPasswordResetEmail,
  sendVerificationEmail,
} from "./mailer";
import { onSessionCreated } from "./login-alerts";
import {
  guardOtpSend,
  rememberTwoFactorMethod,
  sendTwoFactorOtp,
  twoFactorMethodPlugin,
} from "./two-factor-method";
import { redis } from "./redis";
import { ensurePersonalAccount } from "./teams/context";
import { rememberGithubLogin } from "./teams/github-identity";

/** Lifetime of the password reset link (seconds) */
export const RESET_TOKEN_TTL_SECONDS = 60 * 60;
const RESET_EMAIL_GAP_SECONDS = 120;

/** Whether a reset email can be sent to this address now (yes if Redis is unreachable). */
/** One "you already have an account" email per address per hour. Sent if Redis is unavailable. */
export async function claimExistingAccountEmailSlot(email: string): Promise<boolean> {
  try {
    return (
      (await redis.set(`signup-exists:${email.toLowerCase()}`, "1", "EX", 3600, "NX")) === "OK"
    );
  } catch {
    return true;
  }
}

export async function claimResetEmailSlot(email: string): Promise<boolean> {
  try {
    const ok = await redis.set(
      `pwreset:${email.toLowerCase()}`,
      "1",
      "EX",
      RESET_EMAIL_GAP_SECONDS,
      "NX",
    );
    return ok === "OK";
  } catch {
    return true;
  }
}

/** Whether GitHub sign-in is enabled (the GitHub App's OAuth credentials are set). */
export const githubLoginEnabled = Boolean(env.github.clientId && env.github.clientSecret);

export const auth = betterAuth({
  appName: "Detectline",
  // The address the browser sees: auth requests come through the web
  baseURL: env.webOrigin,
  // Two-step verification (TOTP, authenticator app). Turning it on or off and regenerating backup
  // codes require the password. Only asked on email and password sign-in; GitHub sign-in relies on
  // GitHub's own verification. When the code is asked, "trust this device for 30 days" can be chosen.
  plugins: [
    twoFactor({
      issuer: "Detectline",
      backupCodeOptions: { amount: 10, length: 10 },
      // Emailed code (two-factor-method.ts): valid for 10 minutes, hashed at rest, a new code is
      // required after 5 wrong attempts. The code only goes to accounts that chose email (or are
      // turning it on now); an account using the app can't get a code by email (even if its email is compromised)
      otpOptions: {
        period: 10,
        storeOTP: "hashed",
        allowedAttempts: 5,
        sendOTP: ({ user: u, otp }) => trackBackground(sendTwoFactorOtp(u, otp)),
      },
    }),
    twoFactorMethodPlugin(),
  ],
  basePath: "/api/auth",
  secret: env.authSecret,
  trustedOrigins: [env.webOrigin],
  database: drizzleAdapter(db, { provider: "pg", schema }),
  emailAndPassword: {
    enabled: true,
    minPasswordLength: 8,
    // With verification on there's no automatic sign-in after sign-up; the user clicks the emailed link
    requireEmailVerification: env.requireEmailVerification,
    autoSignIn: !env.requireEmailVerification,
    // Forgot password: the emailed link is valid for an hour and single-use. A reset signs out every
    // session (a stolen session is dropped too). Unregistered addresses get the same response
    // (so registered addresses can't be discovered).
    resetPasswordTokenExpiresIn: RESET_TOKEN_TTL_SECONDS,
    revokeSessionsOnPasswordReset: true,
    sendResetPassword: async ({ user, url }) => {
      // At most one email per address every two minutes, so nobody's inbox can be flooded
      if (!(await claimResetEmailSlot(user.email))) return;
      void trackBackground(
        sendPasswordResetEmail(user.email, user.name, url).catch((err) =>
          console.error("[auth] couldn't send the password reset email", err),
        ),
      );
    },
    // Sign-up with an already registered address: the screen gives everyone the same "check your
    // email" response (registered addresses can't be discovered); the owner of the address is told,
    // with sign-in and password reset links. At most one per address per hour (no inbox flooding)
    onExistingUserSignUp: async ({ user }) => {
      if (!(await claimExistingAccountEmailSlot(user.email))) return;
      void trackBackground(
        sendExistingAccountEmail(user.email, user.name, {
          signIn: `${env.webOrigin}/sign-in`,
          reset: `${env.webOrigin}/forgot-password`,
        }).catch((err) => console.error("[auth] couldn't send the account-exists email", err)),
      );
    },
    // The link arrived by email, so ownership of the address is proven: an unverified account gets
    // verified too (otherwise signing in with the new password would wait for a verification email)
    onPasswordReset: async ({ user }) => {
      if (user.emailVerified) return;
      await db
        .update(schema.user)
        .set({ emailVerified: true, updatedAt: new Date() })
        .where(eq(schema.user.id, user.id));
    },
  },
  // GitHub sign-in and linking GitHub to an existing account (with the GitHub App's OAuth credentials).
  // The linked account's numeric GitHub id is written to account.account_id: it's how we check whether
  // the person approving a test on a PR is a team member (teams/github-identity.ts). Callback:
  // <WEB_ORIGIN>/api/auth/callback/github (must be added in the GitHub App settings).
  ...(githubLoginEnabled
    ? {
        socialProviders: {
          github: { clientId: env.github.clientId, clientSecret: env.github.clientSecret },
        },
      }
    : {}),
  account: {
    accountLinking: {
      enabled: true,
      // GitHub isn't a "trusted provider": if it were, on GitHub sign-in an unverified email on
      // GitHub matching an existing Detectline account would link to that account automatically
      // (account takeover). This way automatic linking only happens with an email GitHub verified.
      // The email on GitHub may differ from the one on Detectline. Only the signed-in person starts
      // linking, and they prove their identity on GitHub.
      allowDifferentEmails: true,
    },
  },
  // A verification email is sent at sign-up. The link reaches the api through the web (/api/auth/verify-email),
  // the account is verified, a session opens and the user is redirected to callbackURL.
  emailVerification: {
    sendOnSignUp: true,
    sendOnSignIn: true,
    autoSignInAfterVerification: true,
    expiresIn: 60 * 60 * 24,
    sendVerificationEmail: async ({ user, url }) => {
      // Send without waiting: a slow SMTP server shouldn't hold the sign-up request
      void trackBackground(
        sendVerificationEmail(user.email, user.name, url).catch((err) =>
          console.error("[auth] couldn't send the verification email", err),
        ),
      );
    },
  },
  // Sign-up requires accepting the privacy policy: the client sends the accepted version, and sign-up
  // is rejected if it isn't the current one. The acceptance time is written with the sign-up (server only).
  user: {
    // Email change (Settings): on a verified account a confirmation link goes to the old address first,
    // then a verification link to the new one; the address changes only once the new one is verified too.
    // Someone with a session left open can't silently change the account's address.
    changeEmail: {
      enabled: true,
      sendChangeEmailConfirmation: async ({ user, newEmail, url }) => {
        void trackBackground(
          sendChangeEmailConfirmation(user.email, user.name, newEmail, url).catch((err) =>
            console.error("[auth] couldn't send the email change confirmation", err),
          ),
        );
      },
    },
    additionalFields: {
      privacyPolicyVersion: { type: "string", required: false, input: true },
      privacyAcceptedAt: { type: "date", required: false, input: false },
      // The settings page reads which method is on from the session (two-factor-method.ts)
      twoFactorMethod: { type: "string", required: false, input: false },
    },
  },
  // The client IP is read only from the X-Real-IP header Caddy sets (client-ip.ts). X-Forwarded-For
  // carries several addresses, so Better Auth didn't trust it and the per-IP limit fell into one
  // shared bucket (3 sign-ins per 10 seconds for the whole site)
  advanced: {
    ipAddress: { ipAddressHeaders: env.trustProxy ? [CLIENT_IP_HEADER] : [] },
  },
  // Session reads aren't rate limited: the web calls them from the server on every page render
  // (lib/session.ts) and there's nothing to guess. If the IP header were ever missing, all users would
  // share one "no-trusted-ip" bucket (100 requests per 10 seconds) and everyone would look signed out.
  rateLimit: {
    customRules: { "/get-session": false },
  },
  hooks: {
    before: createAuthMiddleware(async (ctx) => {
      await guardOtpSend(ctx as never);
      if (ctx.path === "/sign-in/email") {
        const email = (ctx.body as { email?: unknown })?.email;
        if (typeof email === "string" && (await loginLocked(email))) {
          throw new APIError("TOO_MANY_REQUESTS", {
            code: "TOO_MANY_LOGIN_ATTEMPTS",
            message:
              "Too many failed sign-in attempts for this email. Try again in 15 minutes, or reset your password.",
          });
        }
        return;
      }
      if (ctx.path !== "/sign-up/email") return;
      if (
        (ctx.body as { privacyPolicyVersion?: unknown })?.privacyPolicyVersion !==
        PRIVACY_POLICY_VERSION
      ) {
        throw new APIError("BAD_REQUEST", {
          code: "PRIVACY_NOT_ACCEPTED",
          message: "Accept the privacy policy to create an account.",
        });
      }
    }),
    // Wrong passwords are counted per account; a successful sign-in resets the count (login-throttle.ts)
    after: createAuthMiddleware(async (ctx) => {
      await rememberTwoFactorMethod(ctx);
      // Password changed in Settings: notify the account owner (so they notice if it wasn't them)
      if (ctx.path === "/change-password") {
        const u = ctx.context.session?.user;
        if (u && !(ctx.context.returned instanceof APIError)) {
          const revoked =
            (ctx.body as { revokeOtherSessions?: unknown })?.revokeOtherSessions === true;
          void trackBackground(
            sendPasswordChangedEmail(u.email, u.name, revoked).catch((err) =>
              console.error("[auth] couldn't send the password changed email:", err),
            ),
          );
        }
        return;
      }
      if (ctx.path !== "/sign-in/email") return;
      const email = (ctx.body as { email?: unknown })?.email;
      if (typeof email !== "string") return;
      const returned = ctx.context.returned;
      if (returned instanceof APIError) {
        if (returned.status === "UNAUTHORIZED") await recordLoginFailure(email);
        return;
      }
      await clearLoginFailures(email);
    }),
  },
  databaseHooks: {
    // Sign-in from an unrecognized device: email the user (login-alerts.ts). Not awaited; it doesn't
    // slow down the sign-in and none of its errors block it
    session: {
      create: {
        // A suspended account can't sign in (password, GitHub, 2FA: all end by opening a session)
        before: async (s) => {
          const [u] = await db
            .select({ bannedAt: user.bannedAt })
            .from(user)
            .where(eq(user.id, s.userId));
          if (u?.bannedAt) {
            throw new APIError("FORBIDDEN", {
              code: "ACCOUNT_SUSPENDED",
              message: "This account is suspended. Contact contact@detectline.ai.",
            });
          }
        },
        after: async (s) => {
          void onSessionCreated(s);
        },
      },
    },
    // When GitHub is linked the username is read once (display only; matching uses the numeric id)
    account: {
      create: {
        after: async (acc) => {
          if (acc.providerId !== "github" || !acc.accessToken) return;
          await fetch(`${env.github.apiUrl}/user`, {
            headers: {
              accept: "application/vnd.github+json",
              authorization: `Bearer ${acc.accessToken}`,
            },
          })
            .then(async (res) =>
              res.ok ? ((await res.json()) as { id?: number; login?: string }) : null,
            )
            .then(async (me) => {
              if (me?.login && Number(me.id) === Number(acc.accountId)) {
                await rememberGithubLogin(Number(acc.accountId), me.login);
              }
            })
            .catch((err: unknown) => console.error("[auth] couldn't read the GitHub username", err));
        },
      },
    },
    user: {
      create: {
        before: async (u, ctx) => ({
          data: {
            ...u,
            // A non-conforming name is rejected on form sign-up. With GitHub sign-in the name comes
            // from the GitHub profile; if it doesn't conform the sign-in isn't blocked and the email's local part is used
            name:
              ctx?.path === "/sign-up/email"
                ? checkedName(u.name)
                : (normalizeDisplayName(u.name) ?? u.email.split("@")[0]!.slice(0, NAME_MAX)),
            privacyPolicyVersion: PRIVACY_POLICY_VERSION,
            privacyAcceptedAt: new Date(),
          },
        }),
        // No team is created at sign-up: every user gets a personal account (projects and keys are
        // theirs). If missing, it's created on the first request (teams/context.ts)
        after: async (u) => {
          await ensurePersonalAccount(u).catch((err: unknown) =>
            console.error("[auth] couldn't create the user's personal account", err),
          );
        },
      },
      // Name changes from the profile follow the same rule
      update: {
        before: async (u) =>
          "name" in u ? { data: { ...u, name: checkedName(u.name) } } : undefined,
      },
    },
  },
});

export type Session = typeof auth.$Infer.Session;

/** Sign-up or update is rejected with 400 if the name doesn't conform (display-name.ts). */
function checkedName(raw: unknown): string {
  const name = normalizeDisplayName(raw);
  if (name === null) {
    throw new APIError("BAD_REQUEST", {
      code: "INVALID_NAME",
      message: `Use your name: up to ${NAME_MAX} characters, without links or line breaks.`,
    });
  }
  return name;
}
