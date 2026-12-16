/**
 * The team's own Anthropic key (routes/model-key.ts, teams/model-key.ts): format and Anthropic
 * check, stored encrypted and only shown as a hint, removed again, handed to the worker for a
 * run of that team, and the server's fallback key. Skipped without a database.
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
    const r = await client.query(
      "select 1 from information_schema.columns where table_name = 'teams' and column_name = 'anthropic_key_enc'",
    );
    return r.rowCount === 1;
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
  SECRETS_KEY: Buffer.alloc(32, 7).toString("base64"),
  WEB_ORIGIN: "http://localhost:3000",
  REQUIRE_EMAIL_VERIFICATION: "false",
  SMTP_HOST: "",
});
const ORIGIN = { origin: "http://localhost:3000" };
const GOOD = "sk-ant-api03-" + "a".repeat(40) + "WXYZ";

describe("team Anthropic key", { skip: !ready && "TEST_DATABASE_URL not ready" }, () => {
  let app: import("fastify").FastifyInstance;
  let db: typeof import("../db/client").db;
  let schema: typeof import("../db/schema");
  let authSchema: typeof import("../db/auth-schema");
  let keys: typeof import("../teams/model-key");
  let env: typeof import("../env").env;
  let eq: typeof import("drizzle-orm").eq;
  let cookie = "";
  let userId = "";
  let teamId = "";
  let runId = "";

  before(async () => {
    ({ db } = await import("../db/client"));
    schema = await import("../db/schema");
    authSchema = await import("../db/auth-schema");
    keys = await import("../teams/model-key");
    ({ env } = await import("../env"));
    ({ eq } = await import("drizzle-orm"));
    keys.setModelKeyChecker(async (k) => (k.endsWith("WXYZ") ? "ok" : "invalid"));
    const Fastify = (await import("fastify")).default;
    app = Fastify();
    await app.register((await import("./teams")).teamRoutes);
    await app.register((await import("./model-key")).modelKeyRoutes);
    await app.register((await import("./runs")).runRoutes);
    await app.ready();

    const { auth } = await import("../auth");
    const { PRIVACY_POLICY_VERSION } = await import("@detectline/shared");
    const res = (await auth.api.signUpEmail({
      body: {
        name: "Key Owner",
        email: `key-${randomUUID().slice(0, 8)}@key.test`,
        password: "password-123",
        privacyPolicyVersion: PRIVACY_POLICY_VERSION,
      },
      asResponse: true,
    } as never)) as Response;
    userId = ((await res.json()) as { user: { id: string } }).user.id;
    cookie = res.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");
    const me = await app.inject({ method: "GET", url: "/me/teams", headers: { cookie } });
    teamId = (me.json() as { teams: { id: string; personal: boolean }[] }).teams.find(
      (t) => t.personal,
    )!.id;
    const [run] = await db
      .insert(schema.runs)
      .values({ teamId, flowName: "Checkout", instructions: "x", baseUrl: "https://x.test" })
      .returning();
    runId = run!.id;
  });

  after(async () => {
    keys?.setModelKeyChecker(null);
    await app?.close();
    if (runId) await db?.delete(schema.runs).where(eq(schema.runs.id, runId));
    if (teamId) await db?.delete(schema.teams).where(eq(schema.teams.id, teamId));
    if (userId) await db?.delete(authSchema.user).where(eq(authSchema.user.id, userId));
    await (db as unknown as { $client?: { end(): Promise<void> } })?.$client?.end();
    const { redis } = await import("../redis");
    redis.disconnect();
    await (await import("../queue")).closeQueue();
  });

  const put = (key: string, headers: object = ORIGIN) =>
    app.inject({
      method: "PUT",
      url: "/me/team/model-key",
      headers: { cookie, ...headers },
      payload: { key },
    });
  const workerKey = () =>
    app.inject({
      method: "GET",
      url: `/internal/runs/${runId}/model-key`,
      headers: { "x-internal-token": "test" },
    });

  it("no key yet: the worker gets nothing", async () => {
    const view = (
      await app.inject({ method: "GET", url: "/me/team/model-key", headers: { cookie } })
    ).json();
    assert.equal(view.hasKey, false);
    assert.equal(view.canEdit, true);
    assert.equal((await workerKey()).statusCode, 404);
  });

  it("checks the format and the key with Anthropic, saves it encrypted", async () => {
    assert.equal((await put(GOOD, {})).statusCode, 403);
    assert.equal((await put("not-a-key")).json().error, "invalid_format");
    assert.equal((await put("sk-ant-api03-" + "b".repeat(40))).json().error, "invalid_key");
    const ok = await put(GOOD);
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.json().hint, "sk-ant-…WXYZ");

    const [row] = await db.select().from(schema.teams).where(eq(schema.teams.id, teamId));
    assert.ok(row!.anthropicKeyEnc && !row!.anthropicKeyEnc.includes("aaaa"));
    const view = (
      await app.inject({ method: "GET", url: "/me/team/model-key", headers: { cookie } })
    ).json();
    assert.equal(view.hasKey, true);
    assert.equal(view.hint, "sk-ant-…WXYZ");
    assert.ok(!JSON.stringify(view).includes(GOOD));

    const w = await workerKey();
    assert.equal(w.statusCode, 200);
    assert.deepEqual(w.json(), { apiKey: GOOD, source: "team" });
    assert.equal(
      (await app.inject({ method: "GET", url: `/internal/runs/${runId}/model-key` })).statusCode,
      401,
    );
  });

  it("removing the key stops tests from running", async () => {
    const del = await app.inject({
      method: "DELETE",
      url: "/me/team/model-key",
      headers: { cookie, ...ORIGIN },
    });
    assert.equal(del.statusCode, 200);
    assert.equal((await workerKey()).statusCode, 404);
    assert.equal(await keys.hasModelKey(teamId), false);
  });
});
