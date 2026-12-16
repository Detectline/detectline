/**
 * Retention period (runs/retention.ts) and export (routes/team-data.ts), with a real Postgres: files
 * and details of an expired test are deleted, newer ones and teams without a setting are left
 * alone; export is owner-only and contains no secret values.
 */
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, readdir, writeFile, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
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
      "select (select 1 from information_schema.columns where table_name = 'runs' and column_name = 'content_purged_at') as t",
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
const DATA = await mkdtemp(path.join(tmpdir(), "dl-retention-"));
Object.assign(process.env, {
  SCREENSHOTS_DIR: path.join(DATA, "shots"),
  VIDEOS_DIR: path.join(DATA, "videos"),
  TRACES_DIR: path.join(DATA, "traces"),
});

const ORIGIN = { origin: "http://localhost:3000" };

describe("retention and export", { skip: !ready && "TEST_DATABASE_URL not ready" }, () => {
  let app: import("fastify").FastifyInstance;
  let db: typeof import("../db/client").db;
  let schema: typeof import("../db/schema");
  let ret: typeof import("./retention");
  let eq: typeof import("drizzle-orm").eq;
  const tag = randomUUID().slice(0, 8);
  const installationId = 8_900_000 + Math.floor(Math.random() * 999_999);
  const repoId = 6_900_000 + Math.floor(Math.random() * 999_999);
  let teamId = "";
  const who: Record<string, { cookie: string; id: string }> = {};

  async function signUp(name: string) {
    const { auth } = await import("../auth");
    const { PRIVACY_POLICY_VERSION } = await import("@detectline/shared");
    const res = (await auth.api.signUpEmail({
      body: {
        name,
        email: `${name}-${tag}@retention.test`,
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
    ret = await import("./retention");
    ({ eq } = await import("drizzle-orm"));
    const Fastify = (await import("fastify")).default;
    app = Fastify();
    await app.register((await import("@fastify/rate-limit")).default, { global: false });
    await app.register((await import("../routes/team-data")).teamDataRoutes);
    await app.ready();
    who.owner = await signUp("owner");
    who.member = await signUp("member");
    const [t] = await db
      .insert(schema.teams)
      .values({ name: `Retention ${tag}` })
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
    await db?.delete(schema.testAccounts).where(eq(schema.testAccounts.repoId, repoId));
    await db?.delete(schema.repoSettings).where(eq(schema.repoSettings.repoId, repoId));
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

  const run = (over: Record<string, unknown>) => ({
    teamId,
    repoId,
    repoFullName: `acme/shop-${tag}`,
    flowName: "Checkout",
    instructions: "Check the total.",
    baseUrl: "https://shop.example",
    status: "failed",
    summary: "Total is wrong for Ayşe Kaya.",
    steps: [{ index: 1, action: "check_amount", detail: "Error: x", ok: false }],
    videoKey: "v.webm",
    costUsd: 0.2,
    ...over,
  });

  it("retention: files and details of an expired test are deleted; the row and cost stay", async () => {
    const { env } = await import("../env");
    const old = new Date(Date.now() - 40 * 86_400_000);
    const [expired, fresh, running] = await db
      .insert(schema.runs)
      .values([run({ createdAt: old }), run({}), run({ createdAt: old, status: "running" })])
      .returning();
    for (const r of [expired!, fresh!]) {
      await mkdir(path.join(env.screenshotsDir, r.id), { recursive: true });
      await writeFile(path.join(env.screenshotsDir, r.id, "step-1.png"), "x");
    }
    await mkdir(env.videosDir, { recursive: true });
    await writeFile(path.join(env.videosDir, `${expired!.id}.webm`), "x");
    await db.insert(schema.pageSnapshots).values({
      repoId,
      device: "desktop",
      path: "/cart",
      runId: expired!.id,
      screenshotKey: `${expired!.id}/step-1.png`,
      fingerprint: "abc",
    });

    // Nothing is deleted without a setting
    assert.equal(await ret.purgeExpiredRuns(), 0);
    await db.update(schema.teams).set({ retentionDays: 30 }).where(eq(schema.teams.id, teamId));
    assert.equal(await ret.purgeExpiredRuns(), 1);
    assert.equal(await ret.purgeExpiredRuns(), 0, "the second round does nothing");

    const [e] = await db.select().from(schema.runs).where(eq(schema.runs.id, expired!.id));
    assert.ok(e!.contentPurgedAt);
    assert.deepEqual([e!.steps, e!.summary, e!.videoKey], [[], null, null]);
    assert.equal(e!.costUsd, 0.2, "cost stays");
    assert.equal(e!.status, "failed");
    assert.deepEqual(
      await readdir(env.screenshotsDir),
      [fresh!.id],
      "only the new test's files",
    );
    assert.deepEqual(await readdir(env.videosDir), []);
    const snaps = await db
      .select()
      .from(schema.pageSnapshots)
      .where(eq(schema.pageSnapshots.runId, expired!.id));
    assert.equal(snaps.length, 0);
    const [r] = await db.select().from(schema.runs).where(eq(schema.runs.id, running!.id));
    assert.equal(r!.contentPurgedAt, null, "a running test isn't purged");
  });

  it("setting: owner only, only 30/90/365 or empty", async () => {
    const patch = (name: string, retentionDays: unknown) =>
      app.inject({
        method: "PATCH",
        url: "/me/team/retention",
        headers: { ...as(name), ...ORIGIN },
        payload: { retentionDays },
      });
    assert.equal((await patch("member", 90)).statusCode, 403);
    assert.equal((await patch("owner", 7)).statusCode, 400);
    assert.equal((await patch("owner", 90)).statusCode, 200);
    const view = await app.inject({ method: "GET", url: "/me/team/data", headers: as("member") });
    assert.equal(view.json().retentionDays, 90);
    assert.equal((await patch("owner", null)).statusCode, 200);
  });

  it("export: owner only; tests and settings included, no secret values; API cost included", async () => {
    const { encryptSecret } = await import("../secrets");
    await db
      .insert(schema.repoSettings)
      .values({
        repoId,
        slackWebhookEnc: encryptSecret("https://hooks.slack.com/services/T/B/SECRETSECRET", "x"),
        slackWebhookLast4: "CRET",
        modelTier: "sonnet",
      })
      .onConflictDoNothing();
    await db.insert(schema.testAccounts).values({
      repoId,
      label: "Buyer",
      username: "buyer@shop.test",
      passwordEnc: encryptSecret("hunter2-pass", "y"),
    });
    const member = await app.inject({
      method: "GET",
      url: "/me/team/export",
      headers: as("member"),
    });
    assert.equal(member.statusCode, 403);
    const res = await app.inject({ method: "GET", url: "/me/team/export", headers: as("owner") });
    assert.equal(res.statusCode, 200);
    assert.match(
      String(res.headers["content-disposition"]),
      /attachment; filename="detectline-team-/,
    );
    const data = res.json();
    assert.equal(data.format, "detectline-team-export/1");
    assert.deepEqual(data.members.map((m: { role: string }) => m.role).sort(), ["member", "owner"]);
    assert.equal(data.projects[0].name, `acme/shop-${tag}`);
    assert.equal(data.projects[0].settings.modelTier, "sonnet");
    assert.equal(data.testAccounts[0].items[0].username, "buyer@shop.test");
    assert.ok(data.runs.length >= 3);
    assert.equal(data.runs[0].costUsd, 0.2);
    for (const leaked of ["passwordEnc", "slackWebhookEnc", "hunter2", "SECRETSECRET", '"hash"'])
      assert.ok(!res.body.includes(leaked), leaked);
  });
});
