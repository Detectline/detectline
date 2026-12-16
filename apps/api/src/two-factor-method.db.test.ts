/**
 * The two methods of two-step verification (two-factor-method.ts), end to end: a real Postgres and
 * real Better Auth. SMTP isn't configured, so email codes are printed to the console; the test reads
 * them there. Skipped without a database; uses its own addresses.
 */
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import pg from "pg";

const TEST_DB =
  process.env.TEST_DATABASE_URL ??
  "postgres://detectline:detectline@localhost:5432/detectline_test";

async function schemaReady(): Promise<boolean> {
  const client = new pg.Client({ connectionString: TEST_DB, connectionTimeoutMillis: 1500 });
  try {
    await client.connect();
    const r = await client.query("select to_regclass('public.two_factor') as t");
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
});

const WEB = "http://localhost:3000";
const PASSWORD = "password-123";

/** The current 6-digit code from the base32 secret in an otpauth:// URL (RFC 6238, SHA-1, 30 s). */
function totp(uri: string, at = Date.now()): string {
  const secret = new URL(uri).searchParams.get("secret")!;
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const ch of secret.replace(/=+$/, "").toUpperCase()) {
    bits += alphabet.indexOf(ch).toString(2).padStart(5, "0");
  }
  const key = Buffer.from(bits.match(/.{8}/g)!.map((b) => parseInt(b, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 1000 / 30)));
  const h = createHmac("sha1", key).update(counter).digest();
  const o = h[h.length - 1]! & 0xf;
  const n = (h.readUInt32BE(o) & 0x7fffffff) % 1_000_000;
  return String(n).padStart(6, "0");
}

// Without SMTP the mailer prints the code: "Two-step verification code (<address>): 123456"
const mailed: { to: string; code: string }[] = [];
const realLog = console.log;
console.log = (...args: unknown[]) => {
  const m = String(args[0] ?? "").match(/verification code \((.+?)\): (\d{6})/);
  if (m) mailed.push({ to: m[1]!, code: m[2]! });
  else realLog(...args);
};
async function codeFor(to: string, after = 0): Promise<string> {
  for (let i = 0; i < 50; i++) {
    const hit = mailed
      .slice(after)
      .filter((x) => x.to === to)
      .pop();
    if (hit) return hit.code;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`no code mailed to ${to}`);
}

describe(
  "two-step verification: email or app (with a database)",
  { skip: !ready && "TEST_DATABASE_URL not ready" },
  () => {
    let auth: typeof import("./auth").auth;
    let db: typeof import("./db/client").db;
    let schema: typeof import("./db/schema");
    let eq: typeof import("drizzle-orm").eq;
    let redis: typeof import("./redis").redis;
    const tag = randomUUID().slice(0, 8);
    const mailUser = `mail2fa-${tag}@twofa.test`;
    const appUser = `app2fa-${tag}@twofa.test`;
    const cookies: Record<string, string> = {};
    let uri = "";

    const call = (path: string, init: { body?: unknown; cookie?: string } = {}) =>
      auth.handler(
        new Request(`${WEB}/api/auth${path}`, {
          method: init.body ? "POST" : "GET",
          headers: {
            origin: WEB,
            "content-type": "application/json",
            ...(init.cookie ? { cookie: init.cookie } : {}),
          },
          body: init.body ? JSON.stringify(init.body) : undefined,
        }),
      );
    const cookiesOf = (res: Response) =>
      res.headers
        .getSetCookie()
        .map((c) => c.split(";")[0]!)
        .filter((c) => !c.endsWith("="))
        .join("; ");
    const signedIn = async (c: string) =>
      Boolean(
        ((await (await call("/get-session", { cookie: c })).json()) as { user?: unknown } | null)
          ?.user,
      );
    const row = async (email: string) =>
      (await db.select().from(schema.user).where(eq(schema.user.email, email)))[0]!;
    const methodOf = async (cookie?: string) =>
      ((await (await call("/two-factor/method", { cookie })).json()) as { method: string | null })
        .method;
    const clearThrottle = async (email: string) =>
      redis.del(`2fa:otp-sent:${(await row(email)).id}`);

    before(async () => {
      ({ auth } = await import("./auth"));
      ({ db } = await import("./db/client"));
      schema = await import("./db/schema");
      ({ eq } = await import("drizzle-orm"));
      ({ redis } = await import("./redis"));
      const { PRIVACY_POLICY_VERSION } = await import("@detectline/shared");
      for (const email of [mailUser, appUser]) {
        const res = await call("/sign-up/email", {
          body: {
            name: "TwoFA",
            email,
            password: PASSWORD,
            privacyPolicyVersion: PRIVACY_POLICY_VERSION,
          },
        });
        assert.equal(res.status, 200);
        cookies[email] = cookiesOf(res);
      }
    });

    after(async () => {
      console.log = realLog;
      for (const email of [mailUser, appUser]) {
        await db?.delete(schema.user).where(eq(schema.user.email, email));
      }
      await (db as unknown as { $client?: { end(): Promise<void> } })?.$client?.end();
      redis?.disconnect();
    });

    it("turned on by email: the code arrives by email, once verified the method is 'email'", async () => {
      let cookie = cookies[mailUser]!;
      assert.equal(
        (await call("/two-factor/enable", { body: { password: PASSWORD }, cookie })).status,
        200,
      );
      const n = mailed.length;
      assert.equal((await call("/two-factor/send-otp", { body: {}, cookie })).status, 200);
      const code = await codeFor(mailUser, n);
      assert.notEqual(
        (await call("/two-factor/verify-otp", { body: { code: "000000" }, cookie })).status,
        200,
      );
      const ok = await call("/two-factor/verify-otp", { body: { code }, cookie });
      assert.equal(ok.status, 200);
      cookie = cookiesOf(ok) || cookie;
      cookies[mailUser] = cookie;
      const u = await row(mailUser);
      assert.equal(u.twoFactorEnabled, true);
      assert.equal(u.twoFactorMethod, "email");
      // Visible on the session user too (the settings page reads it there)
      const s = (await (await call("/get-session", { cookie })).json()) as {
        user: { twoFactorMethod?: string };
      };
      assert.equal(s.user.twoFactorMethod, "email");
    });

    it("sign-in names the method, the code goes by email, once per 30 seconds; the code opens a session", async () => {
      await clearThrottle(mailUser);
      const first = await call("/sign-in/email", { body: { email: mailUser, password: PASSWORD } });
      assert.equal(
        ((await first.json()) as { twoFactorRedirect?: boolean }).twoFactorRedirect,
        true,
      );
      const pending = cookiesOf(first);
      assert.equal(await methodOf(pending), "email");
      assert.equal(await methodOf(), null, "the method isn't told to a browser that hasn't entered the password");

      const n = mailed.length;
      assert.equal((await call("/two-factor/send-otp", { body: {}, cookie: pending })).status, 200);
      const code = await codeFor(mailUser, n);
      // An immediate second request is rejected and the code in hand stays valid
      assert.equal((await call("/two-factor/send-otp", { body: {}, cookie: pending })).status, 429);
      const ok = await call("/two-factor/verify-otp", { body: { code }, cookie: pending });
      assert.equal(ok.status, 200);
      assert.equal(await signedIn(cookiesOf(ok)), true);
    });

    it("sensitive action confirmation by email: a single-use code", async () => {
      const { sendStepUpEmailCode, stepUpFor, verifyStepUp } = await import("./teams/step-up");
      const id = (await row(mailUser)).id;
      assert.equal(await stepUpFor(id), "email");
      const req = { user: { id }, headers: {} } as never;
      const n = mailed.length;
      assert.equal(await sendStepUpEmailCode(id), "sent");
      assert.equal(await sendStepUpEmailCode(id), "wait");
      const code = await codeFor(mailUser, n);
      assert.deepEqual(await verifyStepUp(req, { code: "000000" }), {
        ok: false,
        error: "wrong_code",
      });
      assert.deepEqual(await verifyStepUp(req, { code }), { ok: true });
      assert.deepEqual(await verifyStepUp(req, { code }), { ok: false, error: "wrong_code" });
    });

    it("no email code is generated for an account using the app", async () => {
      let cookie = cookies[appUser]!;
      const res = await call("/two-factor/enable", { body: { password: PASSWORD }, cookie });
      uri = ((await res.json()) as { totpURI: string }).totpURI;
      const ok = await call("/two-factor/verify-totp", { body: { code: totp(uri) }, cookie });
      assert.equal(ok.status, 200);
      cookie = cookiesOf(ok) || cookie;
      assert.equal((await row(appUser)).twoFactorMethod, "totp");

      const first = await call("/sign-in/email", { body: { email: appUser, password: PASSWORD } });
      const pending = cookiesOf(first);
      assert.equal(await methodOf(pending), "totp");
      const n = mailed.length;
      assert.equal((await call("/two-factor/send-otp", { body: {}, cookie: pending })).status, 400);
      await new Promise((r) => setTimeout(r, 100));
      assert.equal(
        mailed.slice(n).some((x) => x.to === appUser),
        false,
      );
      const { sendStepUpEmailCode, stepUpFor } = await import("./teams/step-up");
      assert.equal(await stepUpFor((await row(appUser)).id), "code");
      assert.equal(await sendStepUpEmailCode((await row(appUser)).id), "not_email");
    });

    it("turning it off clears the method; it can be turned on again with the app", async () => {
      let cookie = cookies[mailUser]!;
      const off = await call("/two-factor/disable", { body: { password: PASSWORD }, cookie });
      assert.equal(off.status, 200);
      cookie = cookiesOf(off) || cookie;
      let u = await row(mailUser);
      assert.notEqual(u.twoFactorEnabled, true);
      assert.equal(u.twoFactorMethod, null);
      const res = await call("/two-factor/enable", { body: { password: PASSWORD }, cookie });
      assert.equal(res.status, 200, await res.clone().text());
      const appUri = ((await res.json()) as { totpURI: string }).totpURI;
      assert.equal(
        (await call("/two-factor/verify-totp", { body: { code: totp(appUri) }, cookie })).status,
        200,
      );
      u = await row(mailUser);
      assert.equal(u.twoFactorEnabled, true);
      assert.equal(u.twoFactorMethod, "totp");
    });
  },
);
