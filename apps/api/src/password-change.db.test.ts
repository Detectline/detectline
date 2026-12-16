/**
 * Password change, end to end: a real Postgres, Redis and Better Auth. The emailed-code flow in
 * Settings (password-change.ts) and Better Auth's /change-password endpoint with the current
 * password. SMTP isn't configured, so the notification email is printed to the console; the test
 * reads it there. Skipped without a database; uses its own address.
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

const notices: string[] = [];
const codes = new Map<string, string>();
const realLog = console.log;
console.log = (...args: unknown[]) => {
  const line = String(args[0] ?? "");
  const m = line.match(/Password changed notice \((.+?)\)/);
  const c = line.match(/Two-step verification code \((.+?)\): (\d{6})/);
  if (m) notices.push(m[1]!);
  else if (c) codes.set(c[1]!, c[2]!);
  else realLog(...args);
};

describe(
  "password change (with a database)",
  { skip: !ready && "TEST_DATABASE_URL not ready" },
  () => {
    let auth: typeof import("./auth").auth;
    let db: typeof import("./db/client").db;
    let schema: typeof import("./db/schema");
    let eq: typeof import("drizzle-orm").eq;
    const email = `pwchange-${randomUUID().slice(0, 8)}@pw.test`;
    const NEW = "brand-new-pass-42";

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
    const signIn = async (password: string) =>
      call("/sign-in/email", { body: { email, password } });
    const waitNotice = async () => {
      for (let i = 0; i < 50 && !notices.includes(email); i++) {
        await new Promise((r) => setTimeout(r, 20));
      }
      return notices.includes(email);
    };

    before(async () => {
      ({ auth } = await import("./auth"));
      ({ db } = await import("./db/client"));
      schema = await import("./db/schema");
      ({ eq } = await import("drizzle-orm"));
      const { PRIVACY_POLICY_VERSION } = await import("@detectline/shared");
      const res = await call("/sign-up/email", {
        body: {
          name: "Pw",
          email,
          password: PASSWORD,
          privacyPolicyVersion: PRIVACY_POLICY_VERSION,
        },
      });
      assert.equal(res.status, 200);
    });

    after(async () => {
      console.log = realLog;
      await db?.delete(schema.user).where(eq(schema.user.email, email));
      await (db as unknown as { $client?: { end(): Promise<void> } })?.$client?.end();
      (await import("./redis")).redis.disconnect();
    });

    it("no change with a wrong current password, no notification", async () => {
      const cookie = cookiesOf(await signIn(PASSWORD));
      const res = await call("/change-password", {
        body: { currentPassword: "wrong-password-1", newPassword: NEW },
        cookie,
      });
      assert.equal(res.status, 400);
      await new Promise((r) => setTimeout(r, 100));
      assert.equal(notices.includes(email), false);
      assert.equal((await signIn(PASSWORD)).status, 200);
    });

    it("changes with the right password, other sessions close, this device stays signed in, notification sent", async () => {
      const other = cookiesOf(await signIn(PASSWORD));
      const here = cookiesOf(await signIn(PASSWORD));
      const res = await call("/change-password", {
        body: { currentPassword: PASSWORD, newPassword: NEW, revokeOtherSessions: true },
        cookie: here,
      });
      assert.equal(res.status, 200);
      const fresh = cookiesOf(res) || here;
      assert.equal(await signedIn(fresh), true, "this device stays signed in");
      assert.equal(await signedIn(other), false, "the other device was signed out");
      assert.equal(await waitNotice(), true, "notification email");
      assert.notEqual((await signIn(PASSWORD)).status, 200, "the old password fails");
      assert.equal((await signIn(NEW)).status, 200, "the new password works");
    });

    describe("with an emailed code (current password not required)", () => {
      let pc: typeof import("./password-change");
      const sessionOf = async (c: string) =>
        (await (await call("/get-session", { cookie: c })).json()) as {
          user: { id: string };
          session: { token: string };
        };
      const clearThrottle = async (userId: string) =>
        (await import("./redis")).redis.del(`pwchange:sent:${userId}`);

      before(async () => {
        pc = await import("./password-change");
      });

      it("a wrong code is rejected, the code becomes invalid after 5 wrong attempts", async () => {
        const s = await sessionOf(cookiesOf(await signIn(NEW)));
        await clearThrottle(s.user.id);
        assert.equal(await pc.sendPasswordCode(s.user.id), "sent");
        assert.equal(await pc.sendPasswordCode(s.user.id), "wait", "no resend within 30 s");
        const code = codes.get(email)!;
        assert.match(code, /^\d{6}$/);
        const wrong = code === "000000" ? "111111" : "000000";
        for (let i = 0; i < 4; i++) {
          assert.deepEqual(await pc.verifyPasswordCode(s.user.id, wrong), {
            ok: false,
            error: "wrong",
          });
        }
        assert.deepEqual(await pc.verifyPasswordCode(s.user.id, wrong), {
          ok: false,
          error: "expired",
        });
        assert.deepEqual(await pc.verifyPasswordCode(s.user.id, code), {
          ok: false,
          error: "expired",
        });
      });

      it("changes with the code: the permission is single-use, other sessions close, this device stays signed in", async () => {
        notices.length = 0;
        const other = cookiesOf(await signIn(NEW));
        const here = cookiesOf(await signIn(NEW));
        const s = await sessionOf(here);
        await clearThrottle(s.user.id);
        assert.equal(await pc.sendPasswordCode(s.user.id), "sent");
        const v = await pc.verifyPasswordCode(s.user.id, codes.get(email)!);
        assert.equal(v.ok, true);
        if (!v.ok) return;
        // The code is used once
        assert.equal((await pc.verifyPasswordCode(s.user.id, codes.get(email)!)).ok, false);

        const base = { userId: s.user.id, sessionToken: s.session.token, revokeOthers: true };
        assert.deepEqual(
          await pc.setPasswordWithGrant({ ...base, grant: v.grant, newPassword: "short" }),
          { ok: false, error: "too_short" },
        );
        assert.deepEqual(
          await pc.setPasswordWithGrant({ ...base, grant: "nope", newPassword: "third-pass-77" }),
          { ok: false, error: "bad_grant" },
        );
        const r = await pc.setPasswordWithGrant({
          ...base,
          grant: v.grant,
          newPassword: "third-pass-77",
        });
        assert.equal(r.ok, true);
        assert.deepEqual(
          await pc.setPasswordWithGrant({ ...base, grant: v.grant, newPassword: "fourth-pass-88" }),
          { ok: false, error: "bad_grant" },
          "the grant is used once",
        );
        assert.equal(await signedIn(here), true, "this device stays signed in");
        assert.equal(await signedIn(other), false, "the other device was signed out");
        assert.equal(await waitNotice(), true, "notification email");
        assert.notEqual((await signIn(NEW)).status, 200, "the old password fails");
        assert.equal((await signIn("third-pass-77")).status, 200, "the new password works");
      });

      it("an account without a password (GitHub) sets its first password with the code", async () => {
        const s = await sessionOf(cookiesOf(await signIn("third-pass-77")));
        await db.delete(schema.account).where(eq(schema.account.userId, s.user.id));
        await clearThrottle(s.user.id);
        await pc.sendPasswordCode(s.user.id);
        const v = await pc.verifyPasswordCode(s.user.id, codes.get(email)!);
        assert.equal(v.ok, true);
        if (!v.ok) return;
        const r = await pc.setPasswordWithGrant({
          userId: s.user.id,
          sessionToken: s.session.token,
          grant: v.grant,
          newPassword: "github-first-pass",
          revokeOthers: false,
        });
        assert.equal(r.ok, true);
        assert.equal((await signIn("github-first-pass")).status, 200);
      });
    });
  },
);
