/**
 * Sign-up with an already registered address: the screen gives everyone the same response, no new
 * account is created, the old account doesn't change; the address owner gets an "you already have an
 * account" email (at most hourly). Needs a real Postgres and Redis; skipped otherwise.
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
    const r = await client.query("select to_regclass('public.user') as t");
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

describe("sign-up with an already registered address", { skip: !ready && "TEST_DATABASE_URL not ready" }, () => {
  const email = `exists-${randomUUID().slice(0, 8)}@example.test`;
  let auth: typeof import("./auth").auth;
  let db: typeof import("./db/client").db;
  let schema: typeof import("./db/schema");
  let eq: typeof import("drizzle-orm").eq;
  let privacyPolicyVersion = "";
  const logs: string[] = [];
  const origLog = console.log;

  const signUp = (name: string, password: string) =>
    auth.api.signUpEmail({
      body: { name, email, password, privacyPolicyVersion },
    } as never) as unknown as Promise<{ token: string | null; user: { id: string } }>;
  const mails = () => logs.filter((l) => l.includes("Account-exists email"));
  const settle = () => new Promise((r) => setTimeout(r, 300));

  before(async () => {
    ({ auth } = await import("./auth"));
    ({ db } = await import("./db/client"));
    schema = await import("./db/schema");
    ({ eq } = await import("drizzle-orm"));
    ({ PRIVACY_POLICY_VERSION: privacyPolicyVersion } = await import("@detectline/shared"));
    const { redis } = await import("./redis");
    await redis.del(`signup-exists:${email}`);
    console.log = (...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    };
  });

  after(async () => {
    console.log = origLog;
    const { redis } = await import("./redis");
    await redis.del(`signup-exists:${email}`);
    const users = await db.select().from(schema.user).where(eq(schema.user.email, email));
    for (const u of users) {
      await db.delete(schema.teamMembers).where(eq(schema.teamMembers.userId, u.id));
      await db.delete(schema.user).where(eq(schema.user.id, u.id));
    }
    redis.disconnect();
    await (db as unknown as { $client?: { end(): Promise<void> } }).$client?.end();
    const { closeQueue } = await import("./queue");
    await closeQueue();
  });

  it("no new account, the old one doesn't change, the owner gets an email (hourly)", async () => {
    const first = await signUp("Asıl sahip", "password-123");
    await settle();
    assert.equal(mails().length, 0);
    const [before] = await db.select().from(schema.user).where(eq(schema.user.email, email));

    // A second sign-up with the same address: the response can't be told apart from the first
    const second = await signUp("Başkası", "other-password-456");
    assert.equal(second.token, null);
    assert.equal(first.token, null);
    assert.notEqual(second.user.id, first.user.id);
    await settle();

    const users = await db.select().from(schema.user).where(eq(schema.user.email, email));
    assert.equal(users.length, 1);
    assert.equal(users[0]!.id, first.user.id);
    assert.equal(users[0]!.name, before!.name);
    assert.equal(users[0]!.updatedAt.getTime(), before!.updatedAt.getTime());

    assert.equal(mails().length, 1);
    assert.match(mails()[0]!, /http:\/\/localhost:3000\/sign-in/);
    assert.match(mails()[0]!, /http:\/\/localhost:3000\/forgot-password/);
    assert.match(mails()[0]!, /Hi Asıl sahip/);

    // Again within an hour: no email
    await signUp("Başkası", "other-password-456");
    await settle();
    assert.equal(mails().length, 1);
  });
});
