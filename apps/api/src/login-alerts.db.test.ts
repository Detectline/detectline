/**
 * New device sign-in alert (login-alerts.ts), with a real Postgres (TEST_DATABASE_URL) and real
 * Better Auth. Skipped without a database; uses its own addresses.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import pg from "pg";

const TEST_DB =
  process.env.TEST_DATABASE_URL ??
  "postgres://detectline:detectline@localhost:5432/detectline_test";

async function schemaReady(): Promise<boolean> {
  const client = new pg.Client({ connectionString: TEST_DB, connectionTimeoutMillis: 1500 });
  try {
    await client.connect();
    const r = await client.query("select to_regclass('public.login_devices') as t");
    return Boolean(r.rows[0]?.t);
  } catch {
    return false;
  } finally {
    await client.end().catch(() => {});
  }
}
const ready = await schemaReady();

Object.assign(process.env, {
  DATABASE_URL: TEST_DB,
  REDIS_URL: process.env.REDIS_URL ?? "redis://localhost:6379",
  INTERNAL_API_TOKEN: "test",
  BETTER_AUTH_SECRET: "t".repeat(40),
  WEB_ORIGIN: "http://localhost:3000",
  REQUIRE_EMAIL_VERIFICATION: "false",
  SMTP_HOST: "",
  // As in prod: the client IP is read from the X-Real-IP header Caddy sets (client-ip.ts)
  TRUST_PROXY: "true",
});

const WEB = "http://localhost:3000";
const PASSWORD = "password-123";
const CHROME_WIN = (v: number) =>
  `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${v}.0.0.0 Safari/537.36`;
const FIREFOX_MAC =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:132.0) Gecko/20100101 Firefox/132.0";
const SAFARI_IOS =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";

describe("new device sign-in alert", { skip: !ready && "TEST_DATABASE_URL not ready" }, () => {
  let auth: typeof import("./auth").auth;
  let db: typeof import("./db/client").db;
  let schema: typeof import("./db/schema");
  let eq: typeof import("drizzle-orm").eq;
  let alerts: typeof import("./login-alerts");
  const email = `newdev-${randomUUID().slice(0, 8)}@newdev.test`;
  let userId = "";

  const signIn = (ua: string, ip: string, password = PASSWORD, extra: object = {}) =>
    auth.handler(
      new Request(`${WEB}/api/auth/sign-in/email`, {
        method: "POST",
        headers: {
          origin: WEB,
          "content-type": "application/json",
          "user-agent": ua,
          "x-real-ip": ip,
          ...extra,
        },
        body: JSON.stringify({ email, password }),
      }),
    );

  before(async () => {
    ({ auth } = await import("./auth"));
    ({ db } = await import("./db/client"));
    schema = await import("./db/schema");
    alerts = await import("./login-alerts");
    ({ eq } = await import("drizzle-orm"));
    const { PRIVACY_POLICY_VERSION } = await import("@detectline/shared");
    const res = await auth.handler(
      new Request(`${WEB}/api/auth/sign-up/email`, {
        method: "POST",
        headers: { origin: WEB, "content-type": "application/json" },
        body: JSON.stringify({
          name: "NewDev",
          email,
          password: PASSWORD,
          privacyPolicyVersion: PRIVACY_POLICY_VERSION,
        }),
      }),
    );
    assert.equal(res.status, 200);
    const [u] = await db.select().from(schema.user).where(eq(schema.user.email, email));
    userId = u!.id;
    // The sign-up session's record is written in the background; start the tests clean
    await new Promise((r) => setTimeout(r, 300));
    await db.delete(schema.loginDevices).where(eq(schema.loginDevices.userId, userId));
  });

  after(async () => {
    await db?.delete(schema.user).where(eq(schema.user.email, email));
    await (db as unknown as { $client?: { end(): Promise<void> } })?.$client?.end();
    const { redis } = await import("./redis");
    redis.disconnect();
  });

  it("first sign-in, browser update, same IP and new device", async () => {
    const at = (ua: string, ip: string) => alerts.recordSignIn({ userId, ip, userAgent: ua });
    assert.equal(await at(CHROME_WIN(130), "203.0.113.5"), "first");
    // Browser updated, IP changed: same device
    assert.equal(await at(CHROME_WIN(131), "198.51.100.7"), "known");
    // Another browser but a known IP (same home, office)
    assert.equal(await at(FIREFOX_MAC, "198.51.100.7"), "known");
    // New browser and new IP: alert
    assert.equal(await at(SAFARI_IOS, "192.0.2.44"), "new");
    // A device seen once is known from then on
    assert.equal(await at(SAFARI_IOS, "192.0.2.99"), "known");
  });

  it("on a real sign-in the session hook records the device", async () => {
    await db.delete(schema.loginDevices).where(eq(schema.loginDevices.userId, userId));
    assert.equal((await signIn(CHROME_WIN(140), "203.0.113.80")).status, 200);
    for (let i = 0; i < 20; i++) {
      const rows = await db
        .select()
        .from(schema.loginDevices)
        .where(eq(schema.loginDevices.userId, userId));
      if (rows.length) {
        assert.equal(rows.length, 1);
        assert.equal(rows[0]!.lastIp, "203.0.113.80");
        assert.equal(rows[0]!.fingerprint, alerts.deviceFingerprint(CHROME_WIN(99)));
        return;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.fail("sign-in not recorded");
  });

  it("email on a new device (at most once every 10 minutes)", async () => {
    const { redis } = await import("./redis");
    await redis.del(`newdevice:${userId}`);
    const r1 = await alerts.onSessionCreated({
      userId,
      ipAddress: "192.0.2.200",
      userAgent: "Mozilla/5.0 (X11; Linux x86_64; rv:130.0) Gecko/20100101 Firefox/130.0",
    });
    assert.equal(r1, "new");
    assert.equal(await redis.exists(`newdevice:${userId}`), 1, "the email counts as sent");
    const r2 = await alerts.onSessionCreated({
      userId,
      ipAddress: "192.0.2.201",
      userAgent: "Mozilla/5.0 (X11; CrOS x86_64) AppleWebKit/537.36 Chrome/130.0 Safari/537.36",
    });
    assert.equal(r2, "new", "new device but the email interval hasn't passed");
  });

  it("the IP is read only from X-Real-IP; the client-written X-Forwarded-For address is ignored", async () => {
    await db.delete(schema.loginDevices).where(eq(schema.loginDevices.userId, userId));
    const res = await signIn(CHROME_WIN(141), "203.0.113.90", PASSWORD, {
      "x-forwarded-for": "6.6.6.6, 203.0.113.90",
    });
    assert.equal(res.status, 200);
    for (let i = 0; i < 20; i++) {
      const rows = await db
        .select()
        .from(schema.loginDevices)
        .where(eq(schema.loginDevices.userId, userId));
      if (rows.length) {
        assert.equal(rows[0]!.lastIp, "203.0.113.90");
        return;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.fail("sign-in not recorded");
  });

  it("per-account sign-in limit: after 10 wrong attempts even the right password is rejected for 15 min", async () => {
    const { redis } = await import("./redis");
    const { LOGIN_FAIL_LIMIT } = await import("./login-throttle");
    await redis.del(`login-fail:${email}`);
    // A successful sign-in resets the counter
    for (let i = 0; i < LOGIN_FAIL_LIMIT - 1; i++) {
      assert.equal((await signIn(FIREFOX_MAC, `198.51.100.${i}`, "wrong-password")).status, 401);
    }
    assert.equal((await signIn(FIREFOX_MAC, "198.51.100.50")).status, 200);
    assert.equal(await redis.exists(`login-fail:${email}`), 0);

    // A different IP each attempt: the per-IP limit doesn't stop it, the per-account limit does
    for (let i = 0; i < LOGIN_FAIL_LIMIT; i++) {
      assert.equal(
        (await signIn(FIREFOX_MAC, `198.51.100.${100 + i}`, "wrong-password")).status,
        401,
      );
    }
    const locked = await signIn(FIREFOX_MAC, "198.51.100.200");
    assert.equal(locked.status, 429);
    assert.equal(((await locked.json()) as { code: string }).code, "TOO_MANY_LOGIN_ATTEMPTS");
    // Uppercase spelling counts as the same account
    const upper = await auth.handler(
      new Request(`${WEB}/api/auth/sign-in/email`, {
        method: "POST",
        headers: { origin: WEB, "content-type": "application/json", "x-real-ip": "198.51.100.201" },
        body: JSON.stringify({ email: email.toUpperCase(), password: PASSWORD }),
      }),
    );
    assert.equal(upper.status, 429);
    await redis.del(`login-fail:${email}`);
    assert.equal((await signIn(FIREFOX_MAC, "198.51.100.202")).status, 200);
  });
});
