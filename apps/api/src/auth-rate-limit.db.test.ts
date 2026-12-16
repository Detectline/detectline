/**
 * Better Auth's per-IP sign-in limit with production settings (NODE_ENV=production, TRUST_PROXY=true):
 * each IP is counted in its own bucket. Previously X-Forwarded-For carried several addresses, so the
 * IP couldn't be resolved and the whole site was counted in one bucket (anyone could lock everyone out).
 * Needs a real Postgres; skipped otherwise.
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
  NODE_ENV: "production",
  DATABASE_URL: TEST_DB,
  REDIS_URL: process.env.REDIS_URL ?? "redis://localhost:6379",
  INTERNAL_API_TOKEN: "test",
  BETTER_AUTH_SECRET: "t".repeat(40),
  WEB_ORIGIN: "http://localhost:3000",
  REQUIRE_EMAIL_VERIFICATION: "false",
  SMTP_HOST: "",
  TRUST_PROXY: "true",
});

const WEB = "http://localhost:3000";

describe("per-IP sign-in limit", { skip: !ready && "TEST_DATABASE_URL not ready" }, () => {
  let auth: typeof import("./auth").auth;
  const email = `ratelimit-${randomUUID().slice(0, 8)}@example.test`;

  const signIn = (headers: Record<string, string>) =>
    auth.handler(
      new Request(`${WEB}/api/auth/sign-in/email`, {
        method: "POST",
        headers: { origin: WEB, "content-type": "application/json", ...headers },
        body: JSON.stringify({ email, password: "wrong-password" }),
      }),
    );

  before(async () => {
    ({ auth } = await import("./auth"));
  });

  after(async () => {
    const { redis } = await import("./redis");
    await redis.del(`login-fail:${email}`);
    redis.disconnect();
    const { db } = await import("./db/client");
    await (db as unknown as { $client?: { end(): Promise<void> } }).$client?.end();
    const { closeQueue } = await import("./queue");
    await closeQueue();
  });

  it("each IP counts separately; changing X-Forwarded-For doesn't bypass the limit", async () => {
    const a = { "x-real-ip": "203.0.113.10" };
    for (let i = 0; i < 3; i++) assert.equal((await signIn(a)).status, 401);
    assert.equal((await signIn(a)).status, 429, "4th attempt from the same IP within 10 s");
    // Another user's IP isn't affected (previously it got 429 because of the shared bucket)
    assert.equal((await signIn({ "x-real-ip": "203.0.113.11" })).status, 401);
    // Even if an attacker writes a fake address in X-Forwarded-For, it's counted with Caddy's IP
    assert.equal(
      (await signIn({ ...a, "x-forwarded-for": `198.51.100.${Math.floor(Math.random() * 200)}` }))
        .status,
      429,
    );
  });
});
