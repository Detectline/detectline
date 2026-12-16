/**
 * Re-authentication before sensitive actions (e.g. ownership transfer): so nothing can be done even
 * with a stolen session.
 *
 * - With app 2FA, the 6-digit code from the authenticator app is required (Better Auth's TOTP
 *   secret, decrypted with the same key; verified per RFC 6238, ±30 s).
 * - With email 2FA, a 6-digit code is emailed (sendStepUpEmailCode): valid for 10 minutes,
 *   single-use, invalid after 5 wrong attempts.
 * - Without 2FA the password is required.
 * - Without a password either (GitHub-only sign-in) there's nothing we can ask; GitHub's own
 *   verification applies.
 */
import { fromNodeHeaders } from "better-auth/node";
import { symmetricDecrypt } from "better-auth/crypto";
import { and, eq } from "drizzle-orm";
import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { auth } from "../auth";
import { db } from "../db/client";
import { account, twoFactor, user } from "../db/auth-schema";
import { env } from "../env";
import { createHash, randomInt } from "node:crypto";
import { sendTwoFactorCodeEmail } from "../mailer";
import { redis } from "../redis";
import { base32Decode, verifyTotp } from "./totp";

export type StepUp = "code" | "email" | "password" | null;

/** What to ask the user for. */
export async function stepUpFor(userId: string): Promise<StepUp> {
  const [[u], [secret], [pw]] = await Promise.all([
    db
      .select({ on: user.twoFactorEnabled, method: user.twoFactorMethod })
      .from(user)
      .where(eq(user.id, userId)),
    db
      .select({ id: twoFactor.id })
      .from(twoFactor)
      .where(and(eq(twoFactor.userId, userId), eq(twoFactor.verified, true)))
      .limit(1),
    db
      .select({ id: account.id })
      .from(account)
      .where(and(eq(account.userId, userId), eq(account.providerId, "credential")))
      .limit(1),
  ]);
  if (u?.on === true && u.method === "email") return "email";
  if (u?.on === true && secret) return "code";
  if (pw) return "password";
  return null;
}

/** Key bytes of the TOTP secret Better Auth stores. */
async function totpKey(userId: string): Promise<Buffer | null> {
  const [row] = await db
    .select({ secret: twoFactor.secret })
    .from(twoFactor)
    .where(and(eq(twoFactor.userId, userId), eq(twoFactor.verified, true)))
    .limit(1);
  if (!row) return null;
  const secret = await symmetricDecrypt({ key: env.authSecret, data: row.secret });
  // Secrets imported from another provider are stored with a "base32:" prefix (Better Auth)
  return secret.startsWith("base32:") ? base32Decode(secret.slice(7)) : Buffer.from(secret, "utf8");
}

export type StepUpResult = { ok: true } | { ok: false; error: string };

/** Verifies the code or password in the request. */
export async function verifyStepUp(
  req: FastifyRequest,
  input: { code?: string | undefined; password?: string | undefined },
): Promise<StepUpResult> {
  const userId = req.user!.id;
  const need = await stepUpFor(userId);
  if (need === "code") {
    if (!input.code) return { ok: false, error: "two_factor_code_required" };
    const key = await totpKey(userId).catch(() => null);
    if (!key || !verifyTotp(key, input.code.replace(/\s/g, ""))) {
      return { ok: false, error: "wrong_code" };
    }
    return { ok: true };
  }
  if (need === "email") {
    if (!input.code) return { ok: false, error: "two_factor_code_required" };
    return (await checkStepUpEmailCode(userId, input.code))
      ? { ok: true }
      : { ok: false, error: "wrong_code" };
  }
  if (need === "password") {
    if (!input.password) return { ok: false, error: "password_required" };
    const ok = await auth.api
      .verifyPassword({
        body: { password: input.password },
        headers: fromNodeHeaders(req.headers),
      })
      .then(() => true)
      .catch(() => false);
    return ok ? { ok: true } : { ok: false, error: "wrong_password" };
  }
  return { ok: true };
}

const EMAIL_CODE_TTL = 10 * 60;
const codeKey = (userId: string) => `stepup:email:${userId}`;
const hash = (code: string) => createHash("sha256").update(code).digest("hex");

/** Sends a confirmation code to a user on the email method (at most once every 30 seconds). */
export async function sendStepUpEmailCode(userId: string): Promise<"sent" | "wait" | "not_email"> {
  if ((await stepUpFor(userId)) !== "email") return "not_email";
  if ((await redis.set(`stepup:email-sent:${userId}`, "1", "EX", 30, "NX")) !== "OK") return "wait";
  const [u] = await db
    .select({ email: user.email, name: user.name })
    .from(user)
    .where(eq(user.id, userId));
  if (!u) return "not_email";
  const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
  await redis.set(codeKey(userId), JSON.stringify({ h: hash(code), n: 0 }), "EX", EMAIL_CODE_TTL);
  await sendTwoFactorCodeEmail(u.email, u.name, code, "confirm");
  return "sent";
}

/** Verifies the code; deletes it if correct (single-use). Invalid after 5 wrong attempts. */
async function checkStepUpEmailCode(userId: string, input: string): Promise<boolean> {
  const raw = await redis.get(codeKey(userId));
  if (!raw) return false;
  const stored = JSON.parse(raw) as { h: string; n: number };
  if (stored.h === hash(input.replace(/\s/g, ""))) {
    await redis.del(codeKey(userId));
    return true;
  }
  if (stored.n + 1 >= 5) await redis.del(codeKey(userId));
  else {
    const ttl = await redis.ttl(codeKey(userId));
    await redis.set(
      codeKey(userId),
      JSON.stringify({ ...stored, n: stored.n + 1 }),
      "EX",
      Math.max(1, ttl),
    );
  }
  return false;
}

// Authentication fields in the body of a sensitive action (other fields are ignored)
const StepUpFields = z.object({
  code: z.string().max(20).optional(),
  password: z.string().max(200).optional(),
});

/**
 * Before a sensitive action: the 2FA code or password in the body is verified. Otherwise 400 with
 * an error code (two_factor_code_required, wrong_code, password_required, wrong_password) is sent
 * and it returns false; the caller returns right away. Called after permission and business-rule
 * checks, right before the action: nobody is asked for a code for something they can't do anyway.
 */
export async function requireStepUp(req: FastifyRequest, reply: FastifyReply): Promise<boolean> {
  const fields = StepUpFields.safeParse(req.body ?? {});
  const check = await verifyStepUp(req, fields.success ? fields.data : {});
  if (check.ok) return true;
  await reply.code(400).send({ error: check.error });
  return false;
}
