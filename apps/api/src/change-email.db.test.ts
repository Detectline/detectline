/**
 * Name and email change, end to end: a real Postgres (TEST_DATABASE_URL) and real Better Auth. SMTP
 * isn't configured, so links are printed to the console; the test reads them there. Skipped without
 * a database; uses its own addresses and doesn't empty the tables.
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
  "name and email change (with a database)",
  { skip: !ready && "TEST_DATABASE_URL not ready" },
  () => {
    let auth: typeof import("./auth").auth;
    let db: typeof import("./db/client").db;
    let schema: typeof import("./db/schema");
    let eq: typeof import("drizzle-orm").eq;
    const run = randomUUID().slice(0, 8);
    const email = `change-${run}@email.test`;
    const newEmail = `changed-${run}@email.test`;
    const takenEmail = `taken-${run}@email.test`;
    let cookie = "";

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
          redirect: "manual",
        }),
      );

    /** Collects the verification links printed to the console during fn. */
    async function links(fn: () => Promise<unknown>): Promise<string[]> {
      const lines: string[] = [];
      const log = console.log;
      console.log = (...args: unknown[]) => void lines.push(args.join(" "));
      try {
        await fn();
        await new Promise((r) => setTimeout(r, 50));
      } finally {
        console.log = log;
      }
      return lines.join("\n").match(/https?:\/\/\S+\/verify-email\?\S+/g) ?? [];
    }

    const userRow = async (id: string) =>
      (await db.select().from(schema.user).where(eq(schema.user.id, id)))[0];

    async function signUpVerified(address: string) {
      const { PRIVACY_POLICY_VERSION } = await import("@detectline/shared");
      await links(() =>
        call("/sign-up/email", {
          body: {
            name: "Change",
            email: address,
            password: "password-123",
            privacyPolicyVersion: PRIVACY_POLICY_VERSION,
          },
        }),
      );
      await db
        .update(schema.user)
        .set({ emailVerified: true })
        .where(eq(schema.user.email, address));
    }

    before(async () => {
      ({ auth } = await import("./auth"));
      ({ db } = await import("./db/client"));
      schema = await import("./db/schema");
      ({ eq } = await import("drizzle-orm"));
      await signUpVerified(email);
      await signUpVerified(takenEmail);
      const res = await call("/sign-in/email", { body: { email, password: "password-123" } });
      assert.equal(res.status, 200);
      cookie = res.headers
        .getSetCookie()
        .map((c) => c.split(";")[0])
        .join("; ");
    });

    after(async () => {
      for (const e of [email, newEmail, takenEmail]) {
        await db?.delete(schema.user).where(eq(schema.user.email, e));
      }
      await (db as unknown as { $client?: { end(): Promise<void> } })?.$client?.end();
      const { redis } = await import("./redis");
      redis.disconnect();
    });

    it("the name changes", async () => {
      const res = await call("/update-user", { body: { name: "New Name" }, cookie });
      assert.equal(res.status, 200);
      const me = (await (await call("/get-session", { cookie })).json()) as {
        user: { name: string };
      };
      assert.equal(me.user.name, "New Name");
    });

    it("the old address confirms first, then the email changes once the new address is verified", async () => {
      const me = (await (await call("/get-session", { cookie })).json()) as {
        user: { id: string };
      };
      const first = await links(() =>
        call("/change-email", { body: { newEmail, callbackURL: "/dashboard/settings" }, cookie }),
      );
      assert.equal(first.length, 1, "confirmation link to the old address");
      assert.equal((await userRow(me.user.id))!.email, email, "not changed yet");

      // Opening the confirmation link (with a session) sends a verification link to the new address
      const second = await links(async () => {
        const r = await auth.handler(
          new Request(first[0]!, { headers: { cookie }, redirect: "manual" }),
        );
        assert.ok([200, 302].includes(r.status), `confirm: ${r.status}`);
      });
      assert.equal(second.length, 1, "verification link to the new address");
      assert.equal((await userRow(me.user.id))!.email, email, "not changed before the new address is verified");

      const r = await auth.handler(
        new Request(second[0]!, { headers: { cookie }, redirect: "manual" }),
      );
      assert.ok([200, 302].includes(r.status), `verify: ${r.status}`);
      const row = await userRow(me.user.id);
      assert.equal(row!.email, newEmail);
      assert.equal(row!.emailVerified, true);
    });

    it("can't switch to another account's address (same response, nothing changes)", async () => {
      const me = (await (await call("/get-session", { cookie })).json()) as {
        user: { id: string };
      };
      const sent = await links(async () => {
        const res = await call("/change-email", { body: { newEmail: takenEmail }, cookie });
        assert.equal(res.status, 200);
      });
      assert.deepEqual(sent, []);
      assert.equal((await userRow(me.user.id))!.email, newEmail);
    });
  },
);
