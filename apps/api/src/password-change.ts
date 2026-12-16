/**
 * Changing the password from Settings: the current password isn't asked; it's confirmed with an emailed code.
 *
 *   1. sendPasswordCode     a 6-digit code is emailed (valid 10 min, once per 30 s, 5 attempts)
 *   2. verifyPasswordCode   if the code is right it's deleted and a single-use grant key is given instead
 *   3. setPasswordWithGrant the key is spent and the password written (created if the account has none)
 *
 * Someone who takes over an open session can't change the password without access to the email.
 * The code and key are kept in Redis only as SHA-256 hashes.
 */
import { createHash, randomBytes, randomInt } from "node:crypto";
import { eq } from "drizzle-orm";
import { auth } from "./auth";
import { trackBackground } from "./background";
import { db } from "./db/client";
import { user } from "./db/auth-schema";
import { sendPasswordChangedEmail, sendTwoFactorCodeEmail } from "./mailer";
import { redis } from "./redis";

export const PASSWORD_MIN = 8;
export const PASSWORD_MAX = 128;

const TTL = 10 * 60;
const MAX_TRIES = 5;
const codeKey = (userId: string) => `pwchange:code:${userId}`;
const grantKey = (userId: string) => `pwchange:grant:${userId}`;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

/** Generates and emails the code. "wait" if requested again within 30 seconds. */
export async function sendPasswordCode(userId: string): Promise<"sent" | "wait" | "no_user"> {
  if ((await redis.set(`pwchange:sent:${userId}`, "1", "EX", 30, "NX")) !== "OK") return "wait";
  const [u] = await db
    .select({ email: user.email, name: user.name })
    .from(user)
    .where(eq(user.id, userId));
  if (!u) return "no_user";
  const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
  await redis.set(codeKey(userId), JSON.stringify({ h: sha(code), n: 0 }), "EX", TTL);
  await sendTwoFactorCodeEmail(u.email, u.name, code, "password");
  return "sent";
}

/**
 * Verifies the code. If right, the code is deleted and a single-use grant key is returned (10 min).
 * The code becomes invalid on the fifth wrong attempt; a new code must be requested.
 */
export async function verifyPasswordCode(
  userId: string,
  input: string,
): Promise<{ ok: true; grant: string } | { ok: false; error: "wrong" | "expired" }> {
  const raw = await redis.get(codeKey(userId));
  if (!raw) return { ok: false, error: "expired" };
  const stored = JSON.parse(raw) as { h: string; n: number };
  if (stored.h === sha(input.replace(/\s/g, ""))) {
    // The same code shouldn't get two grants: the one request whose delete succeeds wins
    if ((await redis.del(codeKey(userId))) !== 1) return { ok: false, error: "expired" };
    const grant = randomBytes(32).toString("base64url");
    await redis.set(grantKey(userId), sha(grant), "EX", TTL);
    return { ok: true, grant };
  }
  if (stored.n + 1 >= MAX_TRIES) {
    await redis.del(codeKey(userId));
    return { ok: false, error: "expired" };
  }
  const ttl = await redis.ttl(codeKey(userId));
  await redis.set(
    codeKey(userId),
    JSON.stringify({ ...stored, n: stored.n + 1 }),
    "EX",
    Math.max(1, ttl),
  );
  return { ok: false, error: "wrong" };
}

export type SetPasswordResult =
  | { ok: true; signedOutOthers: number }
  | { ok: false; error: "bad_grant" | "too_short" | "too_long" };

/**
 * Spends the grant key and writes the password. On a length error the key isn't spent (the user
 * fixes it and retries). revokeOthers: every session other than this one is closed.
 */
export async function setPasswordWithGrant(opts: {
  userId: string;
  sessionToken: string;
  grant: string;
  newPassword: string;
  revokeOthers: boolean;
}): Promise<SetPasswordResult> {
  const { userId, sessionToken, grant, newPassword, revokeOthers } = opts;
  if (newPassword.length < PASSWORD_MIN) return { ok: false, error: "too_short" };
  if (newPassword.length > PASSWORD_MAX) return { ok: false, error: "too_long" };

  const stored = await redis.get(grantKey(userId));
  if (!stored || stored !== sha(grant)) return { ok: false, error: "bad_grant" };
  if ((await redis.del(grantKey(userId))) !== 1) return { ok: false, error: "bad_grant" };

  const ctx = await auth.$context;
  const hash = await ctx.password.hash(newPassword);
  if (await ctx.internalAdapter.findCredentialAccount(userId)) {
    await ctx.internalAdapter.updatePassword(userId, hash);
  } else {
    // An account opened with GitHub: the first password is created here
    await ctx.internalAdapter.createAccount({
      userId,
      providerId: "credential",
      accountId: userId,
      password: hash,
    });
  }

  let signedOutOthers = 0;
  if (revokeOthers) {
    const others = (await ctx.internalAdapter.listSessions(userId))
      .map((s) => s.token)
      .filter((t) => t !== sessionToken);
    if (others.length) await ctx.internalAdapter.deleteSessions(others);
    signedOutOthers = others.length;
  }

  const [u] = await db
    .select({ email: user.email, name: user.name })
    .from(user)
    .where(eq(user.id, userId));
  if (u) {
    void trackBackground(
      sendPasswordChangedEmail(u.email, u.name, revokeOthers).catch((err) =>
        console.error("[auth] couldn't send the password changed email:", err),
      ),
    );
  }
  return { ok: true, signedOutOthers };
}
