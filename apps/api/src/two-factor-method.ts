/**
 * The two methods of two-step verification: an authenticator app ("totp") or a 6-digit code by
 * email ("email"). The user picks one in settings; one is on at a time.
 *
 * Better Auth's twoFactor plugin knows both (verify-totp, send-otp/verify-otp). It doesn't track
 * which method is selected; the user.two_factor_method column does:
 *   - It becomes "email" when turned on with verify-otp, "totp" with verify-totp, and is cleared
 *     when turned off (rememberTwoFactorMethod, the after hook in auth.ts).
 *   - Email codes are only sent to accounts that chose "email" or are turning 2FA on right now
 *     (sendTwoFactorOtp). Even if the email of someone using the app is compromised, the second step
 *     doesn't fall back to email.
 *   - The page for the second sign-in step learns which screen to show from GET
 *     /api/auth/two-factor/method (twoFactorMethodPlugin). It only answers a browser that entered
 *     the right password (has the signed two_factor cookie).
 */
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthEndpoint, getSessionFromCtx } from "better-auth/api";
import { eq } from "drizzle-orm";
import { db } from "./db/client";
import { user } from "./db/auth-schema";
import { sendTwoFactorCodeEmail } from "./mailer";
import { redis } from "./redis";

export type TwoFactorMethod = "totp" | "email";

/** The user's method. With 2FA on but the column empty it's the app (turned on before this feature). */
export async function twoFactorMethodOf(userId: string): Promise<{
  enabled: boolean;
  method: TwoFactorMethod | null;
  email: string;
  name: string;
} | null> {
  const [u] = await db
    .select({
      enabled: user.twoFactorEnabled,
      method: user.twoFactorMethod,
      email: user.email,
      name: user.name,
    })
    .from(user)
    .where(eq(user.id, userId));
  if (!u) return null;
  const enabled = u.enabled === true;
  return {
    enabled,
    method: u.method === "email" ? "email" : enabled ? "totp" : null,
    email: u.email,
    name: u.name,
  };
}

type CookieCtx = {
  getSignedCookie: (name: string, secret: string) => Promise<string | null | false>;
  context: {
    secret: string;
    createAuthCookie: (name: string) => { name: string };
    internalAdapter: {
      findVerificationValue: (id: string) => Promise<{ value: string; expiresAt: Date } | null>;
    };
  };
};

/** The user in the second sign-in step: the signed two_factor cookie of a browser that entered the right password. */
async function pendingSignInUser(ctx: CookieCtx): Promise<string | null> {
  const cookie = ctx.context.createAuthCookie("two_factor");
  const key = await ctx.getSignedCookie(cookie.name, ctx.context.secret);
  if (!key) return null;
  const v = await ctx.context.internalAdapter.findVerificationValue(key);
  if (!v || new Date(v.expiresAt).getTime() <= Date.now()) return null;
  return v.value;
}

/**
 * Before /two-factor/send-otp (before hook in auth.ts): stops it before a code is generated.
 * - No email code is generated for an account on the app method (400).
 * - At most once every 30 seconds per account (429). Stopping it afterwards wouldn't work: Better
 *   Auth saves the new code and invalidates the old one, so if the email didn't go out the user couldn't use the code they have.
 */
export async function guardOtpSend(ctx: { path: string } & CookieCtx): Promise<void> {
  if (ctx.path !== "/two-factor/send-otp") return;
  const session = await getSessionFromCtx(ctx as never).catch(() => null);
  const userId = session?.user.id ?? (await pendingSignInUser(ctx));
  if (!userId) return; // Better Auth rejects it itself
  const info = await twoFactorMethodOf(userId);
  if (info?.enabled && info.method !== "email") {
    throw new APIError("BAD_REQUEST", {
      code: "EMAIL_CODES_OFF",
      message: "This account uses an authenticator app.",
    });
  }
  if ((await redis.set(`2fa:otp-sent:${userId}`, "1", "EX", 30, "NX")) !== "OK") {
    throw new APIError("TOO_MANY_REQUESTS", {
      code: "WAIT_BEFORE_NEW_CODE",
      message: "Wait a few seconds before asking for another code.",
    });
  }
}

/** Better Auth's sendOTP (requests that passed guardOtpSend). Still checks the method once more. */
export async function sendTwoFactorOtp(u: { id: string }, otp: string): Promise<void> {
  const info = await twoFactorMethodOf(u.id);
  if (!info) return;
  if (info.enabled && info.method !== "email") return;
  await sendTwoFactorCodeEmail(info.email, info.name, otp, info.enabled ? "sign-in" : "setup");
}

type HookCtx = {
  path: string;
  context: {
    returned?: unknown;
    newSession?: { user: { id: string } } | null;
    session?: { user: { id: string } } | null;
  };
};

/** Updates the selected method after a successful verification or turn-off (after hook in auth.ts). */
export async function rememberTwoFactorMethod(ctx: HookCtx): Promise<void> {
  const { path } = ctx;
  if (
    path !== "/two-factor/verify-otp" &&
    path !== "/two-factor/verify-totp" &&
    path !== "/two-factor/disable"
  )
    return;
  const returned = ctx.context.returned;
  if (returned instanceof APIError || (returned instanceof Response && !returned.ok)) return;
  if (path === "/two-factor/disable") {
    const id = ctx.context.session?.user.id;
    if (id) await db.update(user).set({ twoFactorMethod: null }).where(eq(user.id, id));
    return;
  }
  const id = ctx.context.newSession?.user.id ?? ctx.context.session?.user.id;
  if (!id) return;
  const [u] = await db
    .select({ method: user.twoFactorMethod, enabled: user.twoFactorEnabled })
    .from(user)
    .where(eq(user.id, id));
  // Written only on first turn-on: sign-ins (method already selected) leave it alone
  if (!u || u.enabled !== true || u.method) return;
  await db
    .update(user)
    .set({ twoFactorMethod: path === "/two-factor/verify-otp" ? "email" : "totp" })
    .where(eq(user.id, id));
}

/** GET /api/auth/two-factor/method: which screen to show in the second sign-in step. */
export function twoFactorMethodPlugin() {
  return {
    id: "two-factor-method",
    endpoints: {
      twoFactorMethod: createAuthEndpoint("/two-factor/method", { method: "GET" }, async (ctx) => {
        const userId = await pendingSignInUser(ctx as unknown as CookieCtx);
        if (!userId) return ctx.json({ method: null });
        const info = await twoFactorMethodOf(userId);
        return ctx.json({ method: info?.method ?? null });
      }),
    },
  } satisfies BetterAuthPlugin;
}
