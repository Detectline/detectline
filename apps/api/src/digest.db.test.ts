/**
 * Monthly summary (digest.ts): scheduling is pure; the summary and sending use a real Postgres
 * (TEST_DATABASE_URL). The database part is skipped without a database.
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
      "select 1 from information_schema.columns where table_name = 'teams' and column_name = 'monthly_digest'",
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
  WEB_ORIGIN: "http://localhost:3000",
  SMTP_HOST: "",
});

describe("monthly summary: scheduling", () => {
  it("last month in Istanbul time; the three days after 09:00 on the 1st", async () => {
    const { previousMonth, digestDue } = await import("./digest");
    // 1 Dec 06:30 UTC = 09:30 Istanbul
    const p = previousMonth(new Date("2026-12-01T06:30:00Z"));
    assert.equal(p.key, "2026-11");
    assert.equal(p.label, "November 2026");
    assert.equal(p.from.toISOString(), "2026-10-31T21:00:00.000Z");
    assert.equal(p.to.toISOString(), "2026-11-30T21:00:00.000Z");
    assert.equal(previousMonth(new Date("2027-01-01T08:00:00Z")).key, "2026-12");
    assert.equal(digestDue(new Date("2026-12-01T05:59:00Z")), false, "08:59 İstanbul");
    assert.equal(digestDue(new Date("2026-12-01T06:00:00Z")), true);
    assert.equal(digestDue(new Date("2026-12-03T20:00:00Z")), true);
    assert.equal(digestDue(new Date("2026-12-04T06:00:00Z")), false);
    assert.equal(digestDue(new Date("2026-12-15T06:00:00Z")), false);
  });
});

describe("monthly summary (with a database)", { skip: !ready && "TEST_DATABASE_URL not ready" }, () => {
  let db: typeof import("./db/client").db;
  let schema: typeof import("./db/schema");
  let digest: typeof import("./digest");
  let eq: typeof import("drizzle-orm").eq;
  const tag = randomUUID().slice(0, 8);
  const ids = { owner: `dg-${tag}-o`, quiet: `dg-${tag}-q` };
  let teamId = "";
  let quietTeam = "";
  const NOW = new Date("2026-12-01T07:00:00Z");

  before(async () => {
    ({ db } = await import("./db/client"));
    schema = await import("./db/schema");
    digest = await import("./digest");
    ({ eq } = await import("drizzle-orm"));
    for (const [id, email] of [
      [ids.owner, `owner-${tag}@digest.test`],
      [ids.quiet, `quiet-${tag}@digest.test`],
    ] as const) {
      await db.insert(schema.user).values({ id, name: id, email, emailVerified: true });
    }
    const [t] = await db.insert(schema.teams).values({ name: "Acme" }).returning();
    const [q] = await db.insert(schema.teams).values({ name: "Quiet" }).returning();
    teamId = t!.id;
    quietTeam = q!.id;
    await db.insert(schema.teamMembers).values([
      { teamId, userId: ids.owner, role: "owner" },
      { teamId: quietTeam, userId: ids.quiet, role: "owner" },
    ]);
    const run = (over: Partial<typeof schema.runs.$inferInsert>) => ({
      teamId,
      flowName: "f",
      instructions: "i",
      baseUrl: "https://x.test",
      status: "passed",
      createdAt: new Date("2026-11-10T10:00:00Z"),
      ...over,
    });
    await db.insert(schema.runs).values([
      run({ repoFullName: "acme/shop", prNumber: 1, costUsd: 0.4 }),
      run({ repoFullName: "acme/shop", prNumber: 1, status: "failed", costUsd: 0.6 }),
      run({ repoFullName: "acme/shop", prNumber: 2, costUsd: 0.5 }),
      run({ repoFullName: "acme/docs", prNumber: 7, status: "failed", costUsd: 0.3 }),
      // Outside the month: not counted
      run({ repoFullName: "acme/shop", prNumber: 3, createdAt: new Date("2026-10-30T10:00:00Z") }),
      run({ repoFullName: "acme/shop", prNumber: 4, createdAt: new Date("2026-12-01T01:00:00Z") }),
    ]);
    const { redis } = await import("./redis");
    await redis.del(`digest:${teamId}:2026-11`, `digest:${quietTeam}:2026-11`);
  });

  after(async () => {
    await db?.delete(schema.teams).where(eq(schema.teams.id, teamId));
    await db?.delete(schema.teams).where(eq(schema.teams.id, quietTeam));
    for (const id of Object.values(ids))
      await db?.delete(schema.user).where(eq(schema.user.id, id));
    await (db as unknown as { $client?: { end(): Promise<void> } })?.$client?.end();
    const { redis } = await import("./redis");
    redis.disconnect();
  });

  it("summary: runs, PRs, problems, spending, most tested repositories", async () => {
    const d = await digest.buildDigest(teamId, digest.previousMonth(NOW));
    assert.deepEqual(d, {
      runs: 4,
      passed: 2,
      failed: 2,
      pullRequests: 3,
      apiCostUsd: 1.8,
      topRepos: [
        { repo: "acme/shop", runs: 3 },
        { repo: "acme/docs", runs: 1 },
      ],
    });
    const { subject, text } = digest.digestText("Acme", digest.previousMonth(NOW), d);
    assert.equal(subject, "Your Detectline summary for November 2026");
    assert.match(text, /Pull requests tested: 3/);
    assert.match(text, /Test runs: 4 \(2 passed, 2 found problems\)/);
    assert.match(text, /Anthropic API cost: \$1\.80/);
    assert.match(text, /- acme\/shop: 3 runs/);
  });

  it("sending: once to a team with tests; none to teams without tests or with it off", async () => {
    const sent: { to: string; subject: string }[] = [];
    const send = async (to: string, subject: string) => {
      sent.push({ to, subject });
    };
    await digest.sendMonthlyDigests(NOW, send);
    const mine = sent.filter((s) => s.to.endsWith("@digest.test"));
    assert.deepEqual(
      mine.map((s) => s.to),
      [`owner-${tag}@digest.test`],
    );
    // Second round: not sent again
    sent.length = 0;
    await digest.sendMonthlyDigests(new Date(NOW.getTime() + 3_600_000), send);
    assert.equal(sent.filter((s) => s.to.endsWith("@digest.test")).length, 0);
    // Not checked at all when it isn't time
    assert.equal(await digest.sendMonthlyDigests(new Date("2026-12-10T07:00:00Z"), send), 0);
  });

  it("retried on the next round if sending fails; not sent if the owner turned it off", async () => {
    const { redis } = await import("./redis");
    await redis.del(`digest:${teamId}:2026-11`);
    await digest.sendMonthlyDigests(NOW, async (to) => {
      if (to.endsWith("@digest.test")) throw new Error("smtp down");
    });
    assert.equal(await redis.exists(`digest:${teamId}:2026-11`), 0, "key deleted");
    await db.update(schema.teams).set({ monthlyDigest: false }).where(eq(schema.teams.id, teamId));
    const sent: string[] = [];
    await digest.sendMonthlyDigests(NOW, async (to) => {
      sent.push(to);
    });
    assert.equal(sent.filter((s) => s.endsWith("@digest.test")).length, 0);
  });
});
