/**
 * Per-account sign-in limit: after 10 wrong password attempts for the same email in 15 minutes,
 * sign-in with that email is closed for 15 minutes. The per-IP limit (Better Auth) doesn't stop an
 * attacker who changes IPs; this limit stops guessing a single account's password.
 *
 * Unregistered addresses are counted the same way, so the response doesn't reveal which addresses
 * are registered. A successful sign-in resets the counter. Sign-in isn't blocked if Redis is unreachable.
 */
import { redis } from "./redis";

export const LOGIN_FAIL_LIMIT = 10;
export const LOGIN_FAIL_WINDOW_SECONDS = 15 * 60;

const key = (email: string) => `login-fail:${email.trim().toLowerCase()}`;

/** Whether sign-in with this email is closed right now. */
export async function loginLocked(email: string): Promise<boolean> {
  try {
    const n = Number(await redis.get(key(email)));
    return n >= LOGIN_FAIL_LIMIT;
  } catch {
    return false;
  }
}

/** Counts a wrong password attempt (the window starts with the first attempt). */
export async function recordLoginFailure(email: string): Promise<void> {
  try {
    const k = key(email);
    const n = await redis.incr(k);
    if (n === 1) await redis.expire(k, LOGIN_FAIL_WINDOW_SECONDS);
  } catch {
    // Not counted without Redis
  }
}

export async function clearLoginFailures(email: string): Promise<void> {
  await redis.del(key(email)).catch(() => {});
}
