/**
 * New device sign-in alert: when an account signs in from an unrecognized device, the user gets an
 * email ("if this wasn't you, change your password and sign out").
 *
 * The device is derived from the browser's User-Agent with version numbers dropped (so a browser
 * update isn't a new device). A sign-in counts as known if the device or the IP was seen before; if
 * both are new an alert goes out. No alert on the account's first sign-in (sign-up). At most one
 * email per account every 10 minutes. No error ever blocks the sign-in.
 */
import { createHash } from "node:crypto";
import { deviceLabel } from "@detectline/shared";
import { and, eq } from "drizzle-orm";
import { user } from "./db/auth-schema";
import { db } from "./db/client";
import { loginDevices } from "./db/schema";
import { env } from "./env";
import { sendNewDeviceEmail } from "./mailer";
import { redis } from "./redis";

const EMAIL_GAP_SECONDS = 10 * 60;

/** Version-less User-Agent summary. */
export function deviceFingerprint(userAgent: string | null | undefined): string {
  const normalized = (userAgent ?? "")
    .toLowerCase()
    .replace(/\d+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return createHash("sha256").update(normalized).digest("hex").slice(0, 32);
}

export type SignInKind = "first" | "known" | "new";

/** Records the sign-in and returns its kind (first sign-in, known, new device). */
export async function recordSignIn(input: {
  userId: string;
  ip: string | null | undefined;
  userAgent: string | null | undefined;
}): Promise<SignInKind> {
  const fp = deviceFingerprint(input.userAgent);
  const ip = input.ip?.trim() || null;
  return db.transaction(async (tx) => {
    const rows = await tx
      .select({ fingerprint: loginDevices.fingerprint, lastIp: loginDevices.lastIp })
      .from(loginDevices)
      .where(eq(loginDevices.userId, input.userId))
      .for("update");
    const kind: SignInKind = !rows.length
      ? "first"
      : rows.some((r) => r.fingerprint === fp || (ip !== null && r.lastIp === ip))
        ? "known"
        : "new";
    const now = new Date();
    await tx
      .insert(loginDevices)
      .values({ userId: input.userId, fingerprint: fp, lastIp: ip, lastSeenAt: now })
      .onConflictDoUpdate({
        target: [loginDevices.userId, loginDevices.fingerprint],
        set: { lastIp: ip, lastSeenAt: now },
      });
    return kind;
  });
}

async function claimEmailSlot(userId: string): Promise<boolean> {
  try {
    return (await redis.set(`newdevice:${userId}`, "1", "EX", EMAIL_GAP_SECONDS, "NX")) === "OK";
  } catch {
    return true;
  }
}

/** A session opened (auth.ts databaseHooks): email if it's a new device. Returns the result (for tests). */
export async function onSessionCreated(s: {
  userId: string;
  ipAddress?: string | null;
  userAgent?: string | null;
}): Promise<SignInKind | "error"> {
  try {
    const kind = await recordSignIn({ userId: s.userId, ip: s.ipAddress, userAgent: s.userAgent });
    if (kind !== "new" || !(await claimEmailSlot(s.userId))) return kind;
    const [u] = await db
      .select({ email: user.email, name: user.name })
      .from(user)
      .where(and(eq(user.id, s.userId)));
    if (!u) return kind;
    await sendNewDeviceEmail(u.email, u.name, {
      device: deviceLabel(s.userAgent),
      ip: s.ipAddress?.trim() || null,
      at: new Date(),
      settingsUrl: `${env.webOrigin}/dashboard/settings`,
      resetUrl: `${env.webOrigin}/forgot-password`,
    });
    return kind;
  } catch (err) {
    console.error("[auth] couldn't process the new device alert", err);
    return "error";
  }
}
