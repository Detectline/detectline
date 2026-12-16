/**
 * Admin panel, end to end: a real Postgres, real Better Auth and 2FA. Every protection layer and
 * every action. Skipped without a database; creates its own users and teams and deletes them at the end.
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
    const r = await client.query("select to_regclass('public.admin_audit_log') as t");
    return Boolean(r.rows[0]?.t);
  } catch {
    return false;
  } finally {
    await client.end().catch(() => {});
  }
}
const ready = await schemaReady();

const tag = randomUUID().slice(0, 8);
const ADMIN = `admin-${tag}@admin.test`;
const KEY = `k${tag}`.padEnd(40, "x");
Object.assign(process.env, {
  DATABASE_URL: TEST_DB,
  REDIS_URL: process.env.REDIS_URL ?? "redis://localhost:6379",
  INTERNAL_API_TOKEN: "test",
  BETTER_AUTH_SECRET: "t".repeat(40),
  WEB_ORIGIN: "http://localhost:3000",
  REQUIRE_EMAIL_VERIFICATION: "false",
  SMTP_HOST: "",
  ALERT_EMAIL: "",
  TRUST_PROXY: "true",
  ADMIN_EMAILS: `someone-else@admin.test, ${ADMIN.toUpperCase()}`,
  ADMIN_URL_KEY: KEY,
});
const WEB = "http://localhost:3000";
const PASSWORD = "password-123";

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
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}

describe(
  "admin panel (with a database)",
  { skip: !ready && "TEST_DATABASE_URL not ready" },
  () => {
    let app: import("fastify").FastifyInstance;
    let auth: typeof import("./../auth").auth;
    let db: typeof import("../db/client").db;
    let schema: typeof import("../db/schema");
    let authSchema: typeof import("../db/auth-schema");
    let eq: typeof import("drizzle-orm").eq;
    let redis: typeof import("../redis").redis;
    let adminCookie = "";
    let userCookie = "";
    let uri = "";
    const emails: string[] = [ADMIN, `user-${tag}@admin.test`];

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
    async function signUp(email: string) {
      const { PRIVACY_POLICY_VERSION } = await import("@detectline/shared");
      const res = await call("/sign-up/email", {
        body: {
          name: "Test Person",
          email,
          password: PASSWORD,
          privacyPolicyVersion: PRIVACY_POLICY_VERSION,
        },
      });
      assert.equal(res.status, 200);
      return cookiesOf(res);
    }
    const req = (
      method: "GET" | "POST",
      url: string,
      o: { cookie?: string; key?: string | null; ip?: string; body?: unknown } = {},
    ) =>
      app.inject({
        method,
        url,
        headers: {
          ...(o.cookie !== undefined ? { cookie: o.cookie } : { cookie: adminCookie }),
          ...(o.key === null ? {} : { "x-admin-key": o.key ?? KEY }),
          "x-real-ip": o.ip ?? "198.51.100.10",
          origin: WEB,
          ...(o.body !== undefined && { "content-type": "application/json" }),
        },
        ...(o.body !== undefined && { payload: JSON.stringify(o.body) }),
      });
    const lastAudit = async (action: string) => {
      const { desc } = await import("drizzle-orm");
      const [row] = await db
        .select()
        .from(schema.adminAuditLog)
        .where(eq(schema.adminAuditLog.action, action))
        .orderBy(desc(schema.adminAuditLog.createdAt))
        .limit(1);
      return row;
    };
    const clearLocks = async () => {
      const keys = await redis.keys("admin:*");
      if (keys.length) await redis.del(...keys);
    };

    before(async () => {
      ({ auth } = await import("../auth"));
      ({ db } = await import("../db/client"));
      schema = await import("../db/schema");
      authSchema = await import("../db/auth-schema");
      ({ eq } = await import("drizzle-orm"));
      ({ redis } = await import("../redis"));
      await clearLocks();
      const Fastify = (await import("fastify")).default;
      const { ZodError } = await import("zod");
      app = Fastify({ trustProxy: true });
      app.setErrorHandler((err, _req, reply) => {
        if (err instanceof ZodError) return reply.code(400).send({ error: "validation" });
        return reply.code((err as { statusCode?: number }).statusCode ?? 500).send({ error: "x" });
      });
      await app.register((await import("./routes")).adminRoutes);
      await app.ready();
      adminCookie = await signUp(ADMIN);
      userCookie = await signUp(emails[1]!);
      await db
        .update(authSchema.user)
        .set({ emailVerified: true })
        .where(eq(authSchema.user.email, ADMIN));
    });

    after(async () => {
      await clearLocks();
      const { inArray } = await import("drizzle-orm");
      const users = await db
        .select({ id: authSchema.user.id })
        .from(authSchema.user)
        .where(inArray(authSchema.user.email, emails));
      const ids = users.map((u) => u.id);
      if (ids.length) {
        const memberships = await db
          .select({ teamId: schema.teamMembers.teamId })
          .from(schema.teamMembers)
          .where(inArray(schema.teamMembers.userId, ids));
        const teamIds = memberships.map((m) => m.teamId);
        if (teamIds.length) await db.delete(schema.teams).where(inArray(schema.teams.id, teamIds));
        await db.delete(authSchema.user).where(inArray(authSchema.user.id, ids));
      }
      await app?.close();
      await (db as unknown as { $client?: { end(): Promise<void> } })?.$client?.end();
      redis.disconnect();
    });

    it("everything is 404 without the key or with a wrong one, for non-admins and with 2FA off", async () => {
      assert.equal((await req("GET", "/admin/session", { key: null })).statusCode, 404);
      assert.equal(
        (await req("GET", "/admin/session", { key: "wrong".padEnd(40, "x") })).statusCode,
        404,
      );
      assert.equal((await req("GET", "/admin/session", { cookie: userCookie })).statusCode, 404);
      assert.equal((await lastAudit("access.denied"))?.details?.reason, "not_admin");
      assert.equal((await req("GET", "/admin/session", { cookie: "" })).statusCode, 404);
      // Admin but 2FA off
      assert.equal((await req("GET", "/admin/session")).statusCode, 404);
      assert.equal((await lastAudit("access.denied"))?.details?.reason, "account");
    });

    it("with 2FA on the panel shows but is locked; a wrong code doesn't unlock it", async () => {
      const en = await call("/two-factor/enable", {
        body: { password: PASSWORD },
        cookie: adminCookie,
      });
      uri = ((await en.json()) as { totpURI: string }).totpURI;
      const v = await call("/two-factor/verify-totp", {
        body: { code: totp(uri) },
        cookie: adminCookie,
      });
      assert.equal(v.status, 200);
      adminCookie = cookiesOf(v) || adminCookie;

      const s = await req("GET", "/admin/session");
      assert.equal(s.statusCode, 200);
      assert.deepEqual(s.json(), { email: ADMIN, unlocked: false, method: "totp" });
      assert.equal((await req("GET", "/admin/overview")).statusCode, 423);
      assert.equal(
        (await req("POST", "/admin/unlock", { body: { code: "000000" } })).statusCode,
        400,
      );
      assert.equal((await req("GET", "/admin/overview")).statusCode, 423);
    });

    it("unlocks with the right code; the same session from another IP is locked", async () => {
      const u = await req("POST", "/admin/unlock", { body: { code: totp(uri) } });
      assert.equal(u.statusCode, 200);
      assert.ok(await lastAudit("unlock"));
      const o = await req("GET", "/admin/overview");
      assert.equal(o.statusCode, 200);
      assert.equal(o.headers["cache-control"], "no-store");
      assert.ok((o.json() as { users: { total: number } }).users.total >= 2);
      assert.equal((await req("GET", "/admin/overview", { ip: "203.0.113.99" })).statusCode, 423);
      // The lock closes when the IP changes: it must be unlocked again from the old IP too
      assert.equal((await req("GET", "/admin/overview")).statusCode, 423);
      // A regular user can't enter even knowing the key
      assert.equal((await req("GET", "/admin/overview", { cookie: userCookie })).statusCode, 404);
      // A used code doesn't unlock twice; the next code (within the ±30 s window) does
      assert.equal(
        (await req("POST", "/admin/unlock", { body: { code: totp(uri) } })).statusCode,
        400,
      );
      assert.equal(
        (await req("POST", "/admin/unlock", { body: { code: totp(uri, Date.now() + 30_000) } }))
          .statusCode,
        200,
      );
    });

    it("creates a user; the new user signs in with the given password", async () => {
      const email = `created-${tag}@admin.test`;
      emails.push(email);
      const c = await req("POST", "/admin/users", { body: { name: "New Person", email } });
      assert.equal(c.statusCode, 201);
      const { password } = c.json() as { password: string };
      assert.ok(password.length >= 12);
      const s = await call("/sign-in/email", { body: { email, password } });
      assert.equal(s.status, 200);
      assert.equal(
        (await req("POST", "/admin/users", { body: { name: "Again", email } })).statusCode,
        409,
      );
      assert.equal((await lastAudit("user.created"))?.category, "user");
    });

    it("suspending deletes sessions and blocks sign-in; unsuspending lets them in; admins can't be suspended", async () => {
      const [u] = await db
        .select({ id: authSchema.user.id })
        .from(authSchema.user)
        .where(eq(authSchema.user.email, emails[1]!));
      const b = await req("POST", `/admin/users/${u!.id}/ban`, { body: { reason: "abuse test" } });
      assert.equal(b.statusCode, 200);
      const sess = await db
        .select()
        .from(authSchema.session)
        .where(eq(authSchema.session.userId, u!.id));
      assert.equal(sess.length, 0);
      const blocked = await call("/sign-in/email", {
        body: { email: emails[1], password: PASSWORD },
      });
      assert.equal(blocked.status, 403);
      assert.equal(
        (await req("POST", `/admin/users/${u!.id}/unban`, { body: {} })).statusCode,
        200,
      );
      const ok = await call("/sign-in/email", { body: { email: emails[1], password: PASSWORD } });
      assert.equal(ok.status, 200);

      const [me] = await db
        .select({ id: authSchema.user.id })
        .from(authSchema.user)
        .where(eq(authSchema.user.email, ADMIN));
      const self = await req("POST", `/admin/users/${me!.id}/ban`, {
        body: { reason: "nope nope" },
      });
      assert.equal(self.statusCode, 409);
    });

    it("teams with members; blocking and unblocking are recorded, tests show in usage", async () => {
      const t = await req("GET", `/admin/teams?q=${encodeURIComponent(emails[1]!)}`);
      assert.equal(t.statusCode, 200);
      const team = (t.json() as { teams: { id: string; members: { email: string }[] }[] })
        .teams[0]!;
      assert.ok(team.members.some((m) => m.email === emails[1]));

      assert.equal(
        (await req("POST", `/admin/teams/${team.id}/block`, { body: { reason: "manual check" } }))
          .statusCode,
        200,
      );
      const blockedList = (await req("GET", "/admin/teams?blocked=1")).json() as {
        teams: { id: string }[];
      };
      assert.ok(blockedList.teams.some((x) => x.id === team.id));
      assert.equal(
        (await req("POST", `/admin/teams/${team.id}/unblock`, { body: {} })).statusCode,
        200,
      );

      const before = (await req("GET", "/admin/usage?days=1")).json() as {
        totals: { runs: number; modelCostUsd: number };
      };
      await db.insert(schema.runs).values({
        teamId: team.id,
        flowName: "Checkout",
        instructions: "x",
        baseUrl: "https://example.com",
        status: "passed",
        costUsd: 0.4,
      });
      const usage = (await req("GET", "/admin/usage?days=1")).json() as {
        totals: { runs: number; modelCostUsd: number };
        teams: { teamId: string; runs: number; modelCostUsd: number }[];
      };
      assert.equal(usage.totals.runs - before.totals.runs, 1);
      const row = usage.teams.find((x) => x.teamId === team.id)!;
      assert.deepEqual({ runs: row.runs, cost: row.modelCostUsd }, { runs: 1, cost: 0.4 });

      const logs = (await req("GET", "/admin/logs?source=admin&category=team")).json() as {
        entries: { action: string }[];
      };
      assert.ok(logs.entries.some((e) => e.action === "team.runs_blocked"));
      assert.equal((await req("GET", "/admin/anomalies")).statusCode, 200);
    });

    it("changes from another site are rejected; locking closes it", async () => {
      const r = await app.inject({
        method: "POST",
        url: "/admin/lock",
        headers: {
          cookie: adminCookie,
          "x-admin-key": KEY,
          "x-real-ip": "198.51.100.10",
          origin: "https://evil.example",
        },
      });
      assert.equal(r.statusCode, 403);
      assert.equal((await req("POST", "/admin/lock", { body: {} })).statusCode, 200);
      assert.equal((await req("GET", "/admin/overview")).statusCode, 423);
    });

    it("5 wrong codes lock the person and IP: even the right code doesn't work", async () => {
      for (let i = 0; i < 5; i++) await req("POST", "/admin/unlock", { body: { code: "111111" } });
      assert.ok(await lastAudit("unlock.locked"));
      assert.equal(
        (await req("POST", "/admin/unlock", { body: { code: totp(uri) } })).statusCode,
        404,
      );
      assert.equal((await req("GET", "/admin/session")).statusCode, 404);
    });
    it("an admin with email 2FA unlocks with the emailed code", async () => {
      const { redis } = await import("../redis");
      const [me] = await db.select().from(authSchema.user).where(eq(authSchema.user.email, ADMIN));
      await redis.del(`admin:fail:user:${me!.id}`, `admin:lock:user:${me!.id}`);
      for (const k of await redis.keys("admin:lock:ip:*")) await redis.del(k);
      for (const k of await redis.keys("admin:fail:ip:*")) await redis.del(k);
      await db
        .update(authSchema.user)
        .set({ twoFactorMethod: "email" })
        .where(eq(authSchema.user.email, ADMIN));
      await req("POST", "/admin/lock");
      const s = await req("GET", "/admin/session");
      assert.equal(s.statusCode, 200);
      assert.equal(s.json().method, "email");
      const mailedCode = new Promise<string>((resolve) => {
        const real = console.log;
        console.log = (...args: unknown[]) => {
          const m = String(args[0] ?? "").match(/verification code \(.+?\): (\d{6})/);
          if (m) {
            console.log = real;
            resolve(m[1]!);
          } else real(...args);
        };
      });
      assert.equal((await req("POST", "/admin/unlock/code")).statusCode, 200);
      const code = await mailedCode;
      assert.equal((await req("POST", "/admin/unlock", { body: { code } })).statusCode, 200);
      assert.equal((await req("GET", "/admin/overview")).statusCode, 200);
      await db
        .update(authSchema.user)
        .set({ twoFactorMethod: "totp" })
        .where(eq(authSchema.user.email, ADMIN));
      assert.equal((await req("POST", "/admin/unlock/code")).statusCode, 400);
    });
  },
);
