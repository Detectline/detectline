/**
 * Admin panel protection. Every request passes these layers in order; if any fails the response is a
 * plain 404 (the panel's existence isn't even revealed) and the attempt is recorded:
 *
 *   1. Is the panel on: ADMIN_EMAILS and ADMIN_URL_KEY (at least 32 characters) must be set.
 *   2. Secret key: the X-Admin-Key header equals ADMIN_URL_KEY (constant-time comparison).
 *      The key only lives in the panel's address (/admin/<key>) and is never linked from anywhere.
 *   3. IP: with ADMIN_ALLOWED_IPS set, the client IP must be on the list.
 *   4. Session: a valid Better Auth session; email in ADMIN_EMAILS and verified, two-step
 *      verification on, account not suspended. The admin role isn't stored in the database: nobody
 *      can make themselves admin through an app bug or by writing to the database.
 *   5. Unlock: even with all of the above the panel is locked. It unlocks with a 6-digit code from
 *      the 2FA method (POST /admin/unlock): the authenticator app or a one-time code sent by email
 *      (POST /admin/unlock/code). The unlock is tied to that session and IP; it closes after 15
 *      minutes of inactivity or 2 hours at most. It closes if the IP changes.
 *   6. Wrong code: 5 wrong attempts in 15 minutes lock the person and IP for 1 hour and send an alert email.
 *      A code can be used only once.
 *
 * Every successful unlock emails ALERT_EMAIL (so it's always known who opened the panel and from
 * where). Every admin action is written to admin_audit_log.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { fromNodeHeaders } from "better-auth/node";
import { eq } from "drizzle-orm";
import type { FastifyReply, FastifyRequest } from "fastify";
import { auth } from "../auth";
import { clientIp } from "../client-ip";
import { db } from "../db/client";
import { user } from "../db/auth-schema";
import { adminAuditLog } from "../db/schema";
import { env } from "../env";
import { sendOpsAlertEmail } from "../mailer";
import { redis } from "../redis";
import { sendStepUpEmailCode, verifyStepUp } from "../teams/step-up";

export const ADMIN_IDLE_SECONDS = 15 * 60;
export const ADMIN_MAX_SECONDS = 2 * 60 * 60;
const FAIL_LIMIT = 5;
const FAIL_WINDOW_SECONDS = 15 * 60;
const LOCK_SECONDS = 60 * 60;

export type AdminCategory = "auth" | "user" | "team" | "billing" | "view" | "security";

export interface AdminIdentity {
  userId: string;
  email: string;
  sessionId: string;
  ip: string;
  /** The unlock code's method: authenticator app or email */
  method: "totp" | "email";
}

declare module "fastify" {
  interface FastifyRequest {
    admin?: AdminIdentity;
  }
}

export const adminEnabled = () => env.adminEmails.length > 0 && env.adminUrlKey.length >= 32;

const sha = (s: string) => createHash("sha256").update(s).digest();
function keyMatches(given: unknown): boolean {
  if (typeof given !== "string" || !given) return false;
  // Hashes are compared so the length doesn't leak either
  return timingSafeEqual(sha(given), sha(env.adminUrlKey));
}

const grantKey = (sessionId: string) => `admin:grant:${sessionId}`;
const failKey = (who: string) => `admin:fail:${who}`;
const lockKey = (who: string) => `admin:lock:${who}`;

/** Admin record. None of its errors break the request (logged if it can't be written). */
export async function adminAudit(
  req: FastifyRequest,
  entry: {
    category: AdminCategory;
    action: string;
    target?: string | null;
    details?: Record<string, unknown>;
    actor?: { userId?: string | null; email?: string | null };
  },
): Promise<void> {
  const actor = entry.actor ?? { userId: req.admin?.userId, email: req.admin?.email };
  await db
    .insert(adminAuditLog)
    .values({
      actorUserId: actor.userId ?? null,
      actorEmail: actor.email ?? null,
      category: entry.category,
      action: entry.action,
      target: entry.target?.slice(0, 300) ?? null,
      details: entry.details ?? null,
      ip: clientIp(req),
      userAgent: String(req.headers["user-agent"] ?? "").slice(0, 300) || null,
    })
    .catch((err: unknown) => req.log.error({ err }, "Couldn't write the admin record"));
}

async function alert(req: FastifyRequest, subject: string, text: string) {
  if (!env.alertEmail) {
    req.log.warn({ subject }, "Admin alert (ALERT_EMAIL empty)");
    return;
  }
  await sendOpsAlertEmail(env.alertEmail, `[Detectline admin] ${subject}`, text).catch(
    (err: unknown) => req.log.error({ err }, "Couldn't send the admin alert"),
  );
}

const notFound = (reply: FastifyReply) => reply.code(404).send({ error: "not_found" });

/** Layers 1-4: identity before unlocking. null if it fails (the response has been sent). */
async function identify(req: FastifyRequest, reply: FastifyReply): Promise<AdminIdentity | null> {
  const ip = clientIp(req);
  if (!adminEnabled() || !keyMatches(req.headers["x-admin-key"])) {
    await notFound(reply);
    return null;
  }
  // Someone who knows the key: every rejection from here on is recorded
  const deny = async (reason: string, actor?: { userId?: string; email?: string }) => {
    await adminAudit(req, {
      category: "security",
      action: "access.denied",
      details: { reason, path: req.url.split("?")[0] },
      actor: actor ?? {},
    });
    await notFound(reply);
    return null;
  };
  if (env.adminAllowedIps.length && !env.adminAllowedIps.includes(ip)) return deny("ip");
  if (await redis.exists(lockKey(`ip:${ip}`))) return deny("locked_ip");

  const session = await auth.api
    .getSession({ headers: fromNodeHeaders(req.headers) })
    .catch(() => null);
  if (!session) return deny("no_session");
  const [u] = await db
    .select({
      id: user.id,
      email: user.email,
      verified: user.emailVerified,
      twoFactor: user.twoFactorEnabled,
      twoFactorMethod: user.twoFactorMethod,
      bannedAt: user.bannedAt,
    })
    .from(user)
    .where(eq(user.id, session.user.id));
  const actor = { userId: session.user.id, email: session.user.email };
  if (!u || !env.adminEmails.includes(u.email.toLowerCase())) return deny("not_admin", actor);
  // Both 2FA methods are valid (app or emailed code); the unlock code comes from that method
  if (!u.verified || u.twoFactor !== true || u.bannedAt) return deny("account", actor);
  if (await redis.exists(lockKey(`user:${u.id}`))) return deny("locked_user", actor);
  return {
    userId: u.id,
    email: u.email,
    sessionId: session.session.id,
    ip,
    method: u.twoFactorMethod === "email" ? "email" : "totp",
  };
}

/** Whether it's unlocked (tied to session and IP, 15 min idle, 2 hours max); extends the time if so. */
async function grantValid(id: AdminIdentity): Promise<boolean> {
  const raw = await redis.get(grantKey(id.sessionId));
  if (!raw) return false;
  try {
    const g = JSON.parse(raw) as { ip: string; at: number; userId: string };
    if (g.userId !== id.userId || g.ip !== id.ip) return false;
    const age = (Date.now() - g.at) / 1000;
    if (age > ADMIN_MAX_SECONDS) return false;
    await redis.expire(
      grantKey(id.sessionId),
      Math.min(ADMIN_IDLE_SECONDS, Math.ceil(ADMIN_MAX_SECONDS - age)),
    );
    return true;
  } catch {
    return false;
  }
}

/** Every panel endpoint: identity + open lock. */
export async function requireAdmin(req: FastifyRequest, reply: FastifyReply) {
  const id = await identify(req, reply);
  if (!id) return;
  if (!(await grantValid(id))) {
    await redis.del(grantKey(id.sessionId));
    return reply.code(423).send({ error: "locked" });
  }
  req.admin = id;
  void reply.header("cache-control", "no-store");
}

/** GET /admin/session: lock status (only answers an admin whose identity checks out). */
export async function adminSession(req: FastifyRequest, reply: FastifyReply) {
  const id = await identify(req, reply);
  if (!id) return;
  void reply.header("cache-control", "no-store");
  return { email: id.email, unlocked: await grantValid(id), method: id.method };
}

/** POST /admin/unlock/code: sends an unlock code to an admin with email 2FA. */
export async function adminUnlockCode(req: FastifyRequest, reply: FastifyReply) {
  const id = await identify(req, reply);
  if (!id) return;
  if (id.method !== "email") return reply.code(400).send({ error: "not_email_method" });
  const r = await sendStepUpEmailCode(id.userId);
  if (r === "wait") return reply.code(429).send({ error: "wait" });
  if (r !== "sent") return reply.code(400).send({ error: "not_email_method" });
  await adminAudit(req, { category: "auth", action: "unlock.code_sent", actor: id });
  return { sent: true };
}

/** POST /admin/unlock { code }: unlock with a 6-digit code. */
export async function adminUnlock(req: FastifyRequest, reply: FastifyReply) {
  const id = await identify(req, reply);
  if (!id) return;
  req.user = { id: id.userId } as never;
  const code = (req.body as { code?: unknown } | undefined)?.code;
  const clean = typeof code === "string" ? code.replace(/\s/g, "") : "";
  let result: { ok: boolean } = /^\d{6}$/.test(clean)
    ? await verifyStepUp(req, { code: clean })
    : { ok: false };
  // The same code can't be used twice (someone in between can't reuse a code they saw)
  if (result.ok) {
    const fresh = await redis.set(`admin:usedcode:${id.userId}:${clean}`, "1", "EX", 120, "NX");
    if (fresh !== "OK") result = { ok: false };
  }
  if (!result.ok) {
    await adminAudit(req, { category: "auth", action: "unlock.failed", actor: id });
    // The wrong-code counter is per person and per IP; at the limit both are locked
    let locked = false;
    for (const who of [`user:${id.userId}`, `ip:${id.ip}`]) {
      const n = await redis.incr(failKey(who));
      if (n === 1) await redis.expire(failKey(who), FAIL_WINDOW_SECONDS);
      if (n >= FAIL_LIMIT) {
        await redis.set(lockKey(who), "1", "EX", LOCK_SECONDS);
        locked = true;
      }
    }
    if (locked) {
      await adminAudit(req, {
        category: "security",
        action: "unlock.locked",
        details: { minutes: LOCK_SECONDS / 60 },
        actor: id,
      });
      await alert(
        req,
        "Admin panel locked after wrong codes",
        `${FAIL_LIMIT} wrong codes for ${id.email} from ${id.ip}. The account and the IP are locked for ${LOCK_SECONDS / 60} minutes.\n\nIf this wasn't you, change the password, rotate ADMIN_URL_KEY and sign out all sessions.`,
      );
    }
    return reply.code(400).send({ error: "wrong_code" });
  }
  await redis.del(failKey(`user:${id.userId}`), failKey(`ip:${id.ip}`));
  await redis.set(
    grantKey(id.sessionId),
    JSON.stringify({ ip: id.ip, at: Date.now(), userId: id.userId }),
    "EX",
    ADMIN_IDLE_SECONDS,
  );
  await adminAudit(req, { category: "auth", action: "unlock", actor: id });
  await alert(
    req,
    `Admin panel opened by ${id.email}`,
    `The admin panel was unlocked by ${id.email} from ${id.ip} (${String(req.headers["user-agent"] ?? "unknown browser").slice(0, 200)}) at ${new Date().toISOString()}.\n\nIf this wasn't you, change the password, rotate ADMIN_URL_KEY and sign out all sessions.`,
  );
  return { ok: true };
}

/** POST /admin/lock: lock the panel now. */
export async function adminLock(req: FastifyRequest) {
  if (req.admin) {
    await redis.del(grantKey(req.admin.sessionId));
    await adminAudit(req, { category: "auth", action: "lock" });
  }
  return { ok: true };
}
