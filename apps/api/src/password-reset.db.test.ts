/**
 * Forgot password, end to end: a real Postgres (TEST_DATABASE_URL) and real Better Auth.
 * SMTP isn't configured, so the reset link is printed to the console; the test reads it there.
 * Skipped when the database is missing or the schema isn't set up. Uses its own addresses and
 * doesn't empty the tables.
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
    const r = await client.query("select to_regclass('public.verification') as t");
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
  REQUIRE_EMAIL_VERIFICATION: "true",
  SMTP_HOST: "",
});

const WEB = "http://localhost:3000";

describe(
  "forgot password (with a database)",
  { skip: !ready && "TEST_DATABASE_URL not ready" },
  () => {
    let auth: typeof import("./auth").auth;
    let db: typeof import("./db/client").db;
    let schema: typeof import("./db/schema");
    let eq: typeof import("drizzle-orm").eq;
    const email = `reset-${randomUUID().slice(0, 8)}@reset.test`;

    /** A request to Better Auth as if it came from the web's address. */
    const call = (path: string, init: { method?: string; body?: unknown; cookie?: string } = {}) =>
      auth.handler(
        new Request(`${WEB}/api/auth${path}`, {
          method: init.method ?? (init.body ? "POST" : "GET"),
          headers: {
            origin: WEB,
            "content-type": "application/json",
            ...(init.cookie ? { cookie: init.cookie } : {}),
          },
          body: init.body ? JSON.stringify(init.body) : undefined,
          redirect: "manual",
        }),
      );

    /** Captures the reset link printed to the console during the request. */
    async function requestLink(): Promise<string | null> {
      const lines: string[] = [];
      const log = console.log;
      console.log = (...args: unknown[]) => void lines.push(args.join(" "));
      try {
        const res = await call("/request-password-reset", {
          body: { email, redirectTo: "/reset-password" },
        });
        assert.equal(res.status, 200);
        // The email is sent without waiting: wait a moment for it to reach the console
        await new Promise((r) => setTimeout(r, 50));
      } finally {
        console.log = log;
      }
      const m = lines.join("\n").match(/https?:\/\/\S+\/reset-password\/\S+/);
      return m ? m[0] : null;
    }

    before(async () => {
      ({ auth } = await import("./auth"));
      ({ db } = await import("./db/client"));
      schema = await import("./db/schema");
      ({ eq } = await import("drizzle-orm"));
      const { PRIVACY_POLICY_VERSION } = await import("@detectline/shared");
      const { redis } = await import("./redis");
      await redis.del(`pwreset:${email}`);
      const res = await call("/sign-up/email", {
        body: {
          name: "Reset",
          email,
          password: "old-password-1",
          privacyPolicyVersion: PRIVACY_POLICY_VERSION,
        },
      });
      assert.equal(res.status, 200);
    });

    after(async () => {
      await db?.delete(schema.user).where(eq(schema.user.email, email));
      await (db as unknown as { $client?: { end(): Promise<void> } })?.$client?.end();
      const { redis } = await import("./redis");
      redis.disconnect();
    });

    it("the link sets a new password, is single-use and verifies the email", async () => {
      // An unverified account can't sign in with the old password
      const before = await call("/sign-in/email", {
        body: { email, password: "old-password-1" },
      });
      assert.equal(before.status, 403);

      const link = await requestLink();
      assert.ok(link, "the reset link must be printed to the console");
      assert.ok(link!.startsWith(`${WEB}/api/auth/reset-password/`));

      // The link redirects from the api to the page on the web with the token
      const open = await auth.handler(new Request(link!, { redirect: "manual" }));
      assert.equal(open.status, 302);
      const target = new URL(open.headers.get("location")!);
      assert.equal(`${target.origin}${target.pathname}`, `${WEB}/reset-password`);
      const token = target.searchParams.get("token");
      assert.ok(token);

      const reset = await call("/reset-password", {
        body: { newPassword: "new-password-1", token },
      });
      assert.equal(reset.status, 200);

      // The same link doesn't work twice
      const again = await call("/reset-password", {
        body: { newPassword: "other-password-1", token },
      });
      assert.equal(again.status, 400);

      // The old password fails; the new one signs in (the email is now verified)
      const old = await call("/sign-in/email", { body: { email, password: "old-password-1" } });
      assert.equal(old.status, 401);
      const ok = await call("/sign-in/email", { body: { email, password: "new-password-1" } });
      assert.equal(ok.status, 200);
    });

    it("a reset signs out every session", async () => {
      const signIn = await call("/sign-in/email", { body: { email, password: "new-password-1" } });
      const cookie = signIn.headers
        .getSetCookie()
        .map((c) => c.split(";")[0])
        .join("; ");
      const session = async () =>
        (await (await call("/get-session", { cookie })).json()) as { user?: unknown } | null;
      assert.ok((await session())?.user);

      const { redis } = await import("./redis");
      await redis.del(`pwreset:${email}`);
      const link = await requestLink();
      const open = await auth.handler(new Request(link!, { redirect: "manual" }));
      const token = new URL(open.headers.get("location")!).searchParams.get("token");
      const reset = await call("/reset-password", {
        body: { newPassword: "newer-password-1", token },
      });
      assert.equal(reset.status, 200);
      assert.equal((await session())?.user ?? null, null);
    });

    it("no second email to the same address within two minutes; an unregistered address gets the same response", async () => {
      const { redis } = await import("./redis");
      await redis.del(`pwreset:${email}`);
      assert.ok(await requestLink());
      assert.equal(await requestLink(), null);

      const res = await call("/request-password-reset", {
        body: {
          email: `nobody-${randomUUID().slice(0, 8)}@reset.test`,
          redirectTo: "/reset-password",
        },
      });
      assert.equal(res.status, 200);
    });

    it("redirects to another site aren't accepted", async () => {
      const res = await call("/request-password-reset", {
        body: { email, redirectTo: "https://evil.example/steal" },
      });
      assert.equal(res.status, 403);
    });
  },
);
