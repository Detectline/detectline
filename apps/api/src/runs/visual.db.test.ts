/**
 * Visual comparison (runs/visual.ts), with a real Postgres. Skipped without a database.
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import pg from "pg";

const TEST_DB =
  process.env.TEST_DATABASE_URL ??
  "postgres://detectline:detectline@localhost:5432/detectline_test";

async function schemaReady(): Promise<boolean> {
  const client = new pg.Client({ connectionString: TEST_DB, connectionTimeoutMillis: 1500 });
  try {
    await client.connect();
    const r = await client.query("select to_regclass('public.page_snapshots') as t");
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
});

const CELLS = 32 * 24;
/** A fingerprint whose first `changed` cells are bright and the rest dark. */
const fp = (changed: number) =>
  Buffer.from(Array.from({ length: CELLS }, (_, i) => (i < changed ? 220 : 20))).toString("base64");

describe("visual comparison", { skip: !ready && "TEST_DATABASE_URL not ready" }, () => {
  let db: typeof import("../db/client").db;
  let schema: typeof import("../db/schema");
  let visual: typeof import("./visual");
  let eq: typeof import("drizzle-orm").eq;
  const repoId = 5_000_000 + Math.floor(Math.random() * 999_999);

  const newRun = async (prNumber: number | null) => {
    const [r] = await db
      .insert(schema.runs)
      .values({
        flowName: "f",
        instructions: "i",
        baseUrl: "https://x.test",
        status: "passed",
        repoId,
        prNumber,
        device: "desktop",
      })
      .returning();
    return { id: r!.id, repoId, device: "desktop", prNumber };
  };

  before(async () => {
    ({ db } = await import("../db/client"));
    schema = await import("../db/schema");
    visual = await import("./visual");
    ({ eq } = await import("drizzle-orm"));
  });

  after(async () => {
    await db?.delete(schema.runs).where(eq(schema.runs.repoId, repoId));
    await (db as unknown as { $client?: { end(): Promise<void> } })?.$client?.end();
  });

  it("no change without a baseline; a passing run becomes the baseline", async () => {
    const r1 = await newRun(1);
    const changes = await visual.compareAndStoreSnapshots(r1, "passed", [
      { path: "/pricing", step: 2, key: "step-2-a.png", fingerprint: fp(0) },
    ]);
    assert.deepEqual(changes, []);
    const rows = await db
      .select()
      .from(schema.pageSnapshots)
      .where(eq(schema.pageSnapshots.repoId, repoId));
    assert.equal(rows.length, 1);
  });

  it("half the page changed on another PR: recorded; small differences and the same PR don't count", async () => {
    const r2 = await newRun(2);
    const changes = await visual.compareAndStoreSnapshots(r2, "failed", [
      { path: "/pricing", step: 3, key: "step-3-b.png", fingerprint: fp(CELLS / 2) },
      { path: "/new", step: 4, key: "step-4-b.png", fingerprint: fp(0) },
    ]);
    assert.equal(changes.length, 1);
    assert.equal(changes[0]!.path, "/pricing");
    assert.equal(changes[0]!.changed, 0.5);
    assert.equal(changes[0]!.baselineKey, "step-2-a.png");
    const [run] = await db.select().from(schema.runs).where(eq(schema.runs.id, r2.id));
    assert.equal(run!.visualChanges?.length, 1);
    // A failed run doesn't become a baseline
    assert.equal(
      (await db.select().from(schema.pageSnapshots).where(eq(schema.pageSnapshots.runId, r2.id)))
        .length,
      0,
    );
    // A 5% difference is under the threshold
    const r3 = await newRun(3);
    assert.deepEqual(
      await visual.compareAndStoreSnapshots(r3, "passed", [
        { path: "/pricing", step: 1, key: "k", fingerprint: fp(Math.round(CELLS * 0.05)) },
      ]),
      [],
    );
    // The same PR's own earlier run isn't the baseline (PR 3's baseline stays PR 1's screenshot)
    const r4 = await newRun(3);
    const same = await visual.compareAndStoreSnapshots(r4, "passed", [
      { path: "/pricing", step: 1, key: "k2", fingerprint: fp(CELLS / 2) },
    ]);
    assert.equal(same.length, 1);
    assert.equal(same[0]!.baselineKey, "step-2-a.png");
  });

  it("the last 5 baselines per page are kept", async () => {
    for (let i = 0; i < 7; i++) {
      const r = await newRun(100 + i);
      await visual.compareAndStoreSnapshots(r, "passed", [
        { path: "/home", step: 1, key: `h${i}`, fingerprint: fp(0) },
      ]);
    }
    const rows = await db
      .select({ key: schema.pageSnapshots.screenshotKey })
      .from(schema.pageSnapshots)
      .where(eq(schema.pageSnapshots.path, "/home"));
    assert.equal(rows.filter((r) => r.key.startsWith("h")).length, 5);
  });
});
