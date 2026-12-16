/**
 * Demo store test (runs/demo.ts, routes/demo.ts), with a real Postgres: needs a key, is limited per
 * team, concurrent requests can't exceed the limit, and it doesn't count as the first real test.
 */
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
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
      "select (select 1 from information_schema.columns where table_name = 'repo_settings' and column_name = 'report_language') as t",
    );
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
  SECRETS_KEY: randomBytes(32).toString("base64"),
});
const ORIGIN = { origin: "http://localhost:3000" };

describe("demo store test", { skip: !ready && "TEST_DATABASE_URL not ready" }, () => {
  let app: import("fastify").FastifyInstance;
  let db: typeof import("../db/client").db;
  let schema: typeof import("../db/schema");
  let eq: typeof import("drizzle-orm").eq;
  const tag = randomUUID().slice(0, 8);
  let teamId = "";
  let otherTeamId = "";
  const who: Record<string, { cookie: string; id: string }> = {};
  const queued: string[] = [];

  async function signUp(name: string) {
    const { auth } = await import("../auth");
    const { PRIVACY_POLICY_VERSION } = await import("@detectline/shared");
    const res = (await auth.api.signUpEmail({
      body: {
        name,
        email: `${name}-${tag}@demo.test`,
        password: "password-123",
        privacyPolicyVersion: PRIVACY_POLICY_VERSION,
      },
      asResponse: true,
    } as never)) as Response;
    const data = (await res.json()) as { user: { id: string } };
    return {
      id: data.user.id,
      cookie: res.headers
        .getSetCookie()
        .map((c) => c.split(";")[0])
        .join("; "),
    };
  }

  const as = (name: string, team = teamId) => ({ cookie: `${who[name]!.cookie}; dl_team=${team}` });
  const start = async (name = "member", team = teamId) => {
    const res = await app.inject({
      method: "POST",
      url: "/me/demo",
      headers: { ...as(name, team), ...ORIGIN },
    });
    const body = res.json() as { runId?: string; existing?: boolean; error?: string };
    if (body.runId) queued.push(body.runId);
    return { status: res.statusCode, ...body };
  };
  const finish = (id: string) =>
    db.update(schema.runs).set({ status: "failed" }).where(eq(schema.runs.id, id));

  before(async () => {
    ({ db } = await import("../db/client"));
    schema = await import("../db/schema");
    ({ eq } = await import("drizzle-orm"));
    const Fastify = (await import("fastify")).default;
    app = Fastify();
    await app.register((await import("../routes/demo")).demoRoutes);
    await app.register((await import("../routes/account")).accountRoutes);
    await app.ready();
    who.owner = await signUp("owner");
    who.member = await signUp("member");
    const [t, o] = await db
      .insert(schema.teams)
      .values([
        { name: `Demo ${tag}`, anthropicKeyEnc: "test" },
        { name: `Other ${tag}`, anthropicKeyEnc: "test" },
      ])
      .returning();
    teamId = t!.id;
    otherTeamId = o!.id;
    await db.insert(schema.teamMembers).values([
      { teamId, userId: who.owner.id, role: "owner" },
      { teamId, userId: who.member.id, role: "member" },
      { teamId: otherTeamId, userId: who.owner.id, role: "owner" },
    ]);
  });

  after(async () => {
    await app?.close();
    const { runQueue } = await import("../queue");
    for (const id of queued) await runQueue.remove(id).catch(() => {});
    for (const t of [teamId, otherTeamId]) {
      if (!t) continue;
      await db?.delete(schema.runs).where(eq(schema.runs.teamId, t));
      await db?.delete(schema.teams).where(eq(schema.teams.id, t));
    }
    for (const c of Object.values(who))
      await db?.delete(schema.user).where(eq(schema.user.id, c.id));
    await (db as unknown as { $client?: { end(): Promise<void> } })?.$client?.end();
    const { redis } = await import("../redis");
    redis.disconnect();
    await (await import("../queue")).closeQueue();
  });

  it("requests from another site are rejected", async () => {
    const res = await app.inject({ method: "POST", url: "/me/demo", headers: as("member") });
    assert.equal(res.statusCode, 403);
  });

  it("without an Anthropic key the demo doesn't start", async () => {
    await db.update(schema.teams).set({ anthropicKeyEnc: null }).where(eq(schema.teams.id, teamId));
    const r = await start();
    assert.deepEqual([r.status, r.error], [409, "no_model_key"]);
    await db
      .update(schema.teams)
      .set({ anthropicKeyEnc: "test" })
      .where(eq(schema.teams.id, teamId));
  });

  it("opens a test without a hold; queued with the demo store", async () => {
    const r = await start();
    assert.equal(r.status, 201);
    assert.equal(r.existing, false);
    const [run] = await db.select().from(schema.runs).where(eq(schema.runs.id, r.runId!));
    assert.equal(run!.trigger, "demo");
    assert.equal(run!.teamId, teamId);
    assert.equal(run!.reservedUsd, null);
    assert.equal(run!.repoId, null);
    assert.equal(run!.baseUrl, "http://localhost:3000/demo-store/index.html");
    const { runQueue } = await import("../queue");
    const job = await runQueue.getJob(r.runId!);
    assert.equal(job?.data.baseUrl, run!.baseUrl);
    assert.equal(job?.data.modelBudgetUsd, 0.3);
    assert.equal(job?.data.github, undefined);
    await finish(r.runId!);
  });

  it("while a demo is running no new one opens, the running one is returned", async () => {
    const a = await start();
    const b = await start("owner");
    assert.equal(a.status, 201);
    assert.equal(b.status, 200);
    assert.equal(b.existing, true);
    assert.equal(b.runId, a.runId);
    await finish(a.runId!);
  });

  it("concurrent requests don't exceed the limit; 3 tests per team", async () => {
    const r = await Promise.all([start(), start("owner")]);
    // One opens it, the other gets it back (lock)
    assert.equal(new Set(r.map((x) => x.runId)).size, 1);
    await finish(r[0]!.runId!);
    const over = await start();
    assert.equal(over.status, 409);
    assert.equal(over.error, "demo_limit");
    const state = (
      await app.inject({ method: "GET", url: "/me/demo", headers: as("member") })
    ).json() as { used: number; limit: number; last: { id: string } | null };
    assert.equal(state.used, 3);
    assert.equal(state.limit, 3);
    assert.equal(state.last?.id, r[0]!.runId);
    // The limit is per team: the other team can still try
    assert.equal((await start("owner", otherTeamId)).status, 201);
  });

  it("a demo test doesn't count as the first real test", async () => {
    const res = await app.inject({ method: "GET", url: "/me/onboarding", headers: as("member") });
    assert.equal((res.json() as { firstRun: boolean }).firstRun, false);
  });
});
