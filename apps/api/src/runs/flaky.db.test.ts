/** Flaky checks from the database (runs/flaky.ts projectFlaky): window and status filter. */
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
    const r = await client.query(
      "select 1 from information_schema.columns where table_name = 'runs' and column_name = 'content_purged_at'",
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
});

describe(
  "flaky checks (with a database)",
  { skip: !ready && "TEST_DATABASE_URL not ready" },
  () => {
    let db: typeof import("../db/client").db;
    let schema: typeof import("../db/schema");
    let eq: typeof import("drizzle-orm").eq;
    const repoId = 9_300_000 + Math.floor(Math.random() * 99_999);

    before(async () => {
      ({ db } = await import("../db/client"));
      schema = await import("../db/schema");
      ({ eq } = await import("drizzle-orm"));
    });
    after(async () => {
      await db?.delete(schema.runs).where(eq(schema.runs.repoId, repoId));
      await (db as unknown as { $client?: { end(): Promise<void> } })?.$client?.end();
    });

    it("computed from finished tests in the last 30 days", async () => {
      const step = (ok: boolean) => [
        {
          index: 1,
          action: "check_amount",
          input: { label: "Total" },
          detail: ok ? "ok" : "Error: wrong",
          ok,
          page: "/cart",
        },
      ];
      const day = 86_400_000;
      const now = Date.now();
      const row = (ok: boolean, ageDays: number, status = ok ? "passed" : "failed") => ({
        repoId,
        flowName: "Checkout",
        instructions: "x",
        baseUrl: "https://shop.test",
        status,
        steps: step(ok),
        createdAt: new Date(now - ageDays * day),
      });
      await db
        .insert(schema.runs)
        .values([
          row(true, 5),
          row(false, 4),
          row(true, 3),
          row(false, 2),
          row(false, 45),
          row(true, 1, "error"),
        ]);
      const { projectFlaky } = await import("./flaky");
      const flaky = await projectFlaky(repoId);
      assert.equal(flaky.length, 1);
      assert.deepEqual([flaky[0]!.passed, flaky[0]!.failed, flaky[0]!.flips], [2, 2, 3]);
    });
  },
);
