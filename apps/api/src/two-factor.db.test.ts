/**
 * Two-step verification (TOTP), end to end: a real Postgres (TEST_DATABASE_URL) and the real Better
 * Auth twoFactor plugin. Codes are generated here per RFC 6238, as an authenticator app does.
 * Skipped without a database; uses its own addresses.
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

describe(
  "two-step verification (with a database)",
  { skip: !ready && "TEST_DATABASE_URL not ready" },
  () => {
    let auth: typeof import("./auth").auth;
    let db: typeof import("./db/client").db;
    let schema: typeof import("./db/schema");
    let eq: typeof import("drizzle-orm").eq;
    const email = `twofa-${randomUUID().slice(0, 8)}@twofa.test`;
    let cookie = "";
    let uri = "";
    let backupCodes: string[] = [];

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

    before(async () => {
      ({ auth } = await import("./auth"));
      ({ db } = await import("./db/client"));
      schema = await import("./db/schema");
      ({ eq } = await import("drizzle-orm"));
      const { PRIVACY_POLICY_VERSION } = await import("@detectline/shared");
      const res = await call("/sign-up/email", {
        body: {
          name: "TwoFA",
          email,
          password: PASSWORD,
          privacyPolicyVersion: PRIVACY_POLICY_VERSION,
        },
      });
      assert.equal(res.status, 200);
      cookie = cookiesOf(res);
    });

    after(async () => {
      await db?.delete(schema.user).where(eq(schema.user.email, email));
      await (db as unknown as { $client?: { end(): Promise<void> } })?.$client?.end();
      const { redis } = await import("./redis");
      redis.disconnect();
    });

    it("turning it on asks for the password; it turns on once the code is verified", async () => {
      assert.equal(
        (await call("/two-factor/enable", { body: { password: "wrong-pass-1" }, cookie })).status,
        400,
      );
      const res = await call("/two-factor/enable", { body: { password: PASSWORD }, cookie });
      assert.equal(res.status, 200);
      const data = (await res.json()) as { totpURI: string; backupCodes: string[] };
      uri = data.totpURI;
      backupCodes = data.backupCodes;
      assert.match(uri, /^otpauth:\/\/totp\/Detectline:/);
      assert.equal(backupCodes.length, 10);
      // Doesn't count as on before the code is verified
      const [before] = await db.select().from(schema.user).where(eq(schema.user.email, email));
      assert.notEqual(before!.twoFactorEnabled, true);

      const verify = await call("/two-factor/verify-totp", { body: { code: totp(uri) }, cookie });
      assert.equal(verify.status, 200);
      cookie = cookiesOf(verify) || cookie;
      const [row] = await db.select().from(schema.user).where(eq(schema.user.email, email));
      assert.equal(row!.twoFactorEnabled, true);
    });

    it("sign-in asks for a code after the password; a wrong code fails, the right one opens a session", async () => {
      const first = await call("/sign-in/email", { body: { email, password: PASSWORD } });
      assert.equal(first.status, 200);
      assert.equal(
        ((await first.json()) as { twoFactorRedirect?: boolean }).twoFactorRedirect,
        true,
      );
      const pending = cookiesOf(first);
      assert.equal(await signedIn(pending), false, "no session without the code");

      const wrong = await call("/two-factor/verify-totp", {
        body: { code: "000000" },
        cookie: pending,
      });
      assert.notEqual(wrong.status, 200);
      const ok = await call("/two-factor/verify-totp", {
        body: { code: totp(uri) },
        cookie: pending,
      });
      assert.equal(ok.status, 200);
      assert.equal(await signedIn(cookiesOf(ok)), true);
    });

    it("a backup code works once", async () => {
      const code = backupCodes[0]!;
      const signIn = async () =>
        cookiesOf(await call("/sign-in/email", { body: { email, password: PASSWORD } }));
      const ok = await call("/two-factor/verify-backup-code", {
        body: { code },
        cookie: await signIn(),
      });
      assert.equal(ok.status, 200);
      const again = await call("/two-factor/verify-backup-code", {
        body: { code },
        cookie: await signIn(),
      });
      assert.notEqual(again.status, 200);
    });

    it("turning it off asks for the password; afterwards sign-in is one step", async () => {
      // The rate limit (3 requests / 10 s) has no effect in tests: Better Auth only enables it in production
      assert.equal(
        (await call("/two-factor/disable", { body: { password: "wrong-pass-1" }, cookie })).status,
        400,
      );
      assert.equal(
        (await call("/two-factor/disable", { body: { password: PASSWORD }, cookie })).status,
        200,
      );
      const res = await call("/sign-in/email", { body: { email, password: PASSWORD } });
      assert.equal(
        ((await res.json()) as { twoFactorRedirect?: boolean }).twoFactorRedirect,
        undefined,
      );
      assert.equal(await signedIn(cookiesOf(res)), true);
    });
  },
);
