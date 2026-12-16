/**
 * Scheduled tests (runs/schedules.ts, routes/schedules.ts), with a real Postgres and Redis: a due
 * test opens a run, doesn't start twice, doesn't run without an Anthropic key; the endpoints check
 * the address and permissions. Skipped without a database.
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
    const r = await client.query("select to_regclass('public.scheduled_tests') as t");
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

const ORIGIN = { origin: "http://localhost:3000" };
const quiet = { error: () => {}, info: () => {} };

describe("scheduled tests", { skip: !ready && "TEST_DATABASE_URL not ready" }, () => {
  let app: import("fastify").FastifyInstance;
  let db: typeof import("../db/client").db;
  let schema: typeof import("../db/schema");
  let sched: typeof import("./schedules");
  let eq: typeof import("drizzle-orm").eq;
  const tag = randomUUID().slice(0, 8);
  const installationId = 8_000_000 + Math.floor(Math.random() * 999_999);
  const repoId = 6_000_000 + Math.floor(Math.random() * 999_999);
  let teamId = "";
  const who: Record<string, { cookie: string; id: string }> = {};

  async function signUp(name: string) {
    const { auth } = await import("../auth");
    const { PRIVACY_POLICY_VERSION } = await import("@detectline/shared");
    const res = (await auth.api.signUpEmail({
      body: {
        name,
        email: `${name}-${tag}@sched.test`,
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

  const as = (name: string) => ({ cookie: `${who[name]!.cookie}; dl_team=${teamId}` });

  before(async () => {
    ({ db } = await import("../db/client"));
    schema = await import("../db/schema");
    sched = await import("./schedules");
    ({ eq } = await import("drizzle-orm"));
    const Fastify = (await import("fastify")).default;
    app = Fastify();
    await app.register((await import("../routes/schedules")).scheduleRoutes);
    await app.ready();
    who.owner = await signUp("owner");
    who.member = await signUp("member");
    const [t] = await db
      .insert(schema.teams)
      .values({ name: `Sched ${tag}` })
      .returning();
    teamId = t!.id;
    await db.insert(schema.teamMembers).values([
      { teamId, userId: who.owner.id, role: "owner" },
      { teamId, userId: who.member.id, role: "member" },
    ]);
    await db.insert(schema.githubInstallations).values({
      id: installationId,
      accountLogin: "acme",
      accountType: "Organization",
      teamId,
    });
    await db.insert(schema.githubRepos).values({
      id: repoId,
      installationId,
      fullName: `acme/shop-${tag}`,
    } as typeof schema.githubRepos.$inferInsert);
  });

  after(async () => {
    await app?.close();
    await db?.delete(schema.runs).where(eq(schema.runs.teamId, teamId));
    await db?.delete(schema.teams).where(eq(schema.teams.id, teamId));
    await db?.delete(schema.githubRepos).where(eq(schema.githubRepos.id, repoId));
    await db
      ?.delete(schema.githubInstallations)
      .where(eq(schema.githubInstallations.id, installationId));
    for (const c of Object.values(who))
      await db?.delete(schema.user).where(eq(schema.user.id, c.id));
    await (db as unknown as { $client?: { end(): Promise<void> } })?.$client?.end();
    const { redis } = await import("../redis");
    redis.disconnect();
    await (await import("../queue")).closeQueue();
  });

  it("endpoints: only https and public addresses; members can't add; at most 10", async () => {
    const add = (name: string, body: Record<string, unknown>) =>
      app.inject({
        method: "POST",
        url: `/me/projects/${repoId}/schedules`,
        headers: { ...as(name), ...ORIGIN },
        payload: body,
      });
    const good = {
      name: "Checkout",
      url: "https://example.com/",
      instructions: "Add a product to the cart and check the total.",
      intervalHours: 6,
    };
    assert.equal((await add("member", good)).statusCode, 403);
    assert.equal((await add("owner", { ...good, url: "http://example.com/" })).statusCode, 400);
    assert.equal((await add("owner", { ...good, url: "https://127.0.0.1/" })).statusCode, 400);
    assert.equal((await add("owner", { ...good, intervalHours: 5 })).statusCode, 400);
    const ok = await add("owner", good);
    assert.equal(ok.statusCode, 201);
    const list = await app.inject({
      method: "GET",
      url: `/me/projects/${repoId}/schedules`,
      headers: as("member"),
    });
    assert.equal(list.statusCode, 200, "members can see it");
    const items = (list.json() as { schedules: { name: string; enabled: boolean }[] }).schedules;
    assert.deepEqual(
      items.map((s) => [s.name, s.enabled]),
      [["Checkout", true]],
    );
    for (let i = 1; i < 10; i++)
      assert.equal((await add("owner", { ...good, name: `T${i}` })).statusCode, 201);
    assert.equal((await add("owner", { ...good, name: "T11" })).statusCode, 409);
    await db.delete(schema.scheduledTests).where(eq(schema.scheduledTests.repoId, repoId));
  });

  it("a due test: doesn't run without a key; with one it starts once; the result is written", async () => {
    const now = new Date("2026-11-24T10:00:00Z");
    const [t] = await db
      .insert(schema.scheduledTests)
      .values({
        teamId,
        repoId,
        repoFullName: `acme/shop-${tag}`,
        name: "Checkout",
        url: "https://example.com/",
        instructions: "Add a product to the cart and check the total.",
        intervalHours: 6,
        nextRunAt: new Date(now.getTime() - 1000),
        createdBy: who.owner.id,
      })
      .returning();

    // No Anthropic key: no run, the test moves to its next time
    assert.equal(await sched.runDueSchedules(now, quiet), 0);
    let [row] = await db
      .select()
      .from(schema.scheduledTests)
      .where(eq(schema.scheduledTests.id, t!.id));
    assert.equal(row!.lastStatus, "no_key");
    assert.equal(row!.nextRunAt.toISOString(), "2026-11-24T16:00:00.000Z");

    // With a key: the run starts with an estimate
    await db
      .update(schema.teams)
      .set({ anthropicKeyEnc: "test" })
      .where(eq(schema.teams.id, teamId));
    const later = new Date("2026-11-24T16:00:30Z");
    assert.equal(await sched.runDueSchedules(later, quiet), 1);
    // Again in the same round: not due
    assert.equal(await sched.runDueSchedules(later, quiet), 0);
    [row] = await db
      .select()
      .from(schema.scheduledTests)
      .where(eq(schema.scheduledTests.id, t!.id));
    assert.ok(row!.lastRunId);
    assert.equal(row!.lastStatus, null);
    const [run] = await db.select().from(schema.runs).where(eq(schema.runs.id, row!.lastRunId!));
    assert.equal(run!.trigger, "schedule");
    assert.equal(run!.scheduledTestId, t!.id);
    assert.equal(run!.repoId, repoId);
    assert.equal(run!.baseUrl, "https://example.com/");
    assert.ok((run!.reservedUsd ?? 0) > 0);

    await sched.recordScheduledResult(run!.id, "failed");
    [row] = await db
      .select()
      .from(schema.scheduledTests)
      .where(eq(schema.scheduledTests.id, t!.id));
    assert.equal(row!.lastStatus, "failed");

    // Doesn't run if the team's monthly limit is reached: "limit"
    await db.update(schema.teams).set({ monthlyLimitUsd: 0.01 }).where(eq(schema.teams.id, teamId));
    await db
      .update(schema.scheduledTests)
      .set({ nextRunAt: new Date(0) })
      .where(eq(schema.scheduledTests.id, t!.id));
    const runsBefore = (await db.select().from(schema.runs).where(eq(schema.runs.teamId, teamId)))
      .length;
    assert.equal(await sched.runDueSchedules(new Date("2026-11-24T23:00:00Z"), quiet), 0);
    [row] = await db
      .select()
      .from(schema.scheduledTests)
      .where(eq(schema.scheduledTests.id, t!.id));
    assert.equal(row!.lastStatus, "limit");
    assert.equal(
      (await db.select().from(schema.runs).where(eq(schema.runs.teamId, teamId))).length,
      runsBefore,
      "no new run",
    );
    await db.update(schema.teams).set({ monthlyLimitUsd: null }).where(eq(schema.teams.id, teamId));

    // A disabled test doesn't run
    await db
      .update(schema.scheduledTests)
      .set({ enabled: false, nextRunAt: new Date(0) })
      .where(eq(schema.scheduledTests.id, t!.id));
    assert.equal(await sched.runDueSchedules(new Date("2026-11-25T00:00:00Z"), quiet), 0);
  });
});
