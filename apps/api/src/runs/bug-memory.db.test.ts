/**
 * Lifecycle of the false-alarm mark (runs/bug-memory.ts, real Postgres): a mark on a reproduced
 * problem, failing again after the mark, dropping after 30 days, and a marked problem fixed after a
 * code change (the mark is overturned).
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import pg from "pg";
import type { RunReproduction, StepResult } from "@detectline/shared";

const TEST_DB =
  process.env.TEST_DATABASE_URL ??
  "postgres://detectline:detectline@localhost:5432/detectline_test";

async function schemaReady(): Promise<boolean> {
  const client = new pg.Client({ connectionString: TEST_DB, connectionTimeoutMillis: 1500 });
  try {
    await client.connect();
    const r = await client.query(
      "select 1 from information_schema.columns where table_name = 'known_bugs' and column_name = 'dismissal_overturned'",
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

const check = (index: number, label: string, ok: boolean): StepResult =>
  ({
    index,
    action: "check_amount",
    input: { label, formula: "1" },
    detail: ok ? "ok" : `Error: ${label} is wrong`,
    ok,
    page: "/cart",
  }) as StepResult;
const reproduced = (step: number): RunReproduction =>
  ({
    status: "reproduced",
    checks: [{ step, action: "check_amount", failedAgain: true }],
  }) as RunReproduction;

describe(
  "false-alarm mark lifecycle",
  { skip: !ready && "TEST_DATABASE_URL not ready" },
  () => {
    let db: typeof import("../db/client").db;
    let schema: typeof import("../db/schema");
    let mem: typeof import("./bug-memory");
    let eq: typeof import("drizzle-orm").eq;
    let and: typeof import("drizzle-orm").and;
    const repoId = 9_400_000 + Math.floor(Math.random() * 99_999);
    const pr = 7;

    const newRun = async (sha: string) => {
      const [r] = await db
        .insert(schema.runs)
        .values({
          flowName: "x",
          instructions: "x",
          baseUrl: "https://shop.test",
          repoId,
          prNumber: pr,
          headSha: sha,
          status: "failed",
        })
        .returning({ id: schema.runs.id });
      return r!.id;
    };
    const bugOf = async (label: string) => {
      const [b] = await db
        .select()
        .from(schema.knownBugs)
        .where(
          and(
            eq(schema.knownBugs.repoId, repoId),
            eq(schema.knownBugs.targetNorm, label.toLowerCase()),
          ),
        );
      return b!;
    };

    before(async () => {
      ({ db } = await import("../db/client"));
      schema = await import("../db/schema");
      mem = await import("./bug-memory");
      ({ eq, and } = await import("drizzle-orm"));
    });
    after(async () => {
      await db?.delete(schema.knownBugs).where(eq(schema.knownBugs.repoId, repoId));
      await db?.delete(schema.runs).where(eq(schema.runs.repoId, repoId));
      await (db as unknown as { $client?: { end(): Promise<void> } })?.$client?.end();
      const { redis } = await import("../redis");
      redis.disconnect();
      const { closeQueue } = await import("../queue");
      await closeQueue();
    });

    it("a mark on a reproduced problem: saved and given to the agent; cleared on undo", async () => {
      const r1 = await newRun("sha1");
      await mem.processRunBugs(r1, [check(0, "VAT", false)], reproduced(0));
      let vat = await bugOf("VAT");
      assert.equal(vat.lastReproduced, true);

      const marked = await mem.setBugStatus(repoId, vat.id, "dismissed", "github:ayse");
      assert.equal(marked?.dismissedDespiteRepro, true);
      assert.equal(marked?.dismissedBy, "github:ayse");
      assert.ok(marked?.dismissedAt);
      assert.equal((await mem.getFalseAlarmsForAgent(repoId)).length, 1);

      const undone = await mem.setBugStatus(repoId, vat.id, "open");
      assert.equal(undone?.dismissedDespiteRepro, false);
      assert.equal(undone?.dismissedAt, null);

      // A problem that didn't reproduce: the mark is trusted
      const r2 = await newRun("sha1");
      await mem.processRunBugs(r2, [check(0, "Shipping", false)], null);
      const ship = await bugOf("Shipping");
      assert.equal(
        (await mem.setBugStatus(repoId, ship.id, "dismissed"))?.dismissedDespiteRepro,
        false,
      );
      vat = await bugOf("VAT");
      assert.equal(vat.status, "open");
    });

    it("a marked problem that fails again is counted and listed for the PR comment", async () => {
      const ship = await bugOf("Shipping");
      const r = await newRun("sha2");
      await mem.processRunBugs(r, [check(0, "Shipping", false)], reproduced(0));
      const after = await bugOf("Shipping");
      assert.equal(after.status, "dismissed");
      assert.equal(after.failedAfterDismissal, 1);
      assert.equal(after.lastReproduced, true);
      assert.equal(after.lastRunId, r);
      assert.deepEqual(
        (await mem.dismissedFailingInRun(r)).map((b) => b.id),
        [ship.id],
      );
    });

    it("a mark older than 30 days: not told to the agent, the problem reopens if it fails", async () => {
      const ship = await bugOf("Shipping");
      await db
        .update(schema.knownBugs)
        .set({ dismissedAt: new Date(Date.now() - 31 * 86_400_000) })
        .where(eq(schema.knownBugs.id, ship.id));
      assert.equal((await mem.getFalseAlarmsForAgent(repoId)).length, 0);
      const r = await newRun("sha3");
      const out = await mem.processRunBugs(r, [check(0, "Shipping", false)], null);
      assert.equal(out.opened, 1);
      const reopened = await bugOf("Shipping");
      assert.equal(reopened.status, "open");
      assert.equal(reopened.dismissedAt, null);
    });

    it("a marked check passing after a code change overturns the mark; passing on the same commit doesn't", async () => {
      const r1 = await newRun("shaA");
      await mem.processRunBugs(r1, [check(0, "Total", false)], null);
      const total = await bugOf("Total");
      await mem.setBugStatus(repoId, total.id, "dismissed", "github:ayse");

      // Passed on the same commit: the agent being inconsistent, the mark stays
      const same = await newRun("shaA");
      await mem.processRunBugs(same, [check(0, "Total", true)], null);
      assert.equal((await bugOf("Total")).status, "dismissed");

      // Passed on another commit: the problem was real and got fixed
      const fixedRun = await newRun("shaB");
      const out = await mem.processRunBugs(fixedRun, [check(0, "Total", true)], null);
      assert.equal(out.fixed, 1);
      const fixed = await bugOf("Total");
      assert.equal(fixed.status, "fixed");
      assert.equal(fixed.dismissalOverturned, true);
      assert.equal(fixed.fixedRunId, fixedRun);
    });
  },
);
