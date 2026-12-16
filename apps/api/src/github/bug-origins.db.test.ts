/**
 * The "Where these problems come from" section of the PR comment, end to end (real Postgres):
 * problem memory (runs/bug-memory.ts) + file-page history (runs/impact.ts) + comment text.
 *   - A problem first failing on this PR is "new", with suspect files; this test's own history
 *     record doesn't make every file a suspect
 *   - A problem found on another PR "existed before this PR"
 *   - One that was fixed and came back "came back"
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import pg from "pg";
import type { StepResult } from "@detectline/shared";

const TEST_DB =
  process.env.TEST_DATABASE_URL ??
  "postgres://detectline:detectline@localhost:5432/detectline_test";

async function schemaReady(): Promise<boolean> {
  const client = new pg.Client({ connectionString: TEST_DB, connectionTimeoutMillis: 1500 });
  try {
    await client.connect();
    const r = await client.query(
      "select 1 from information_schema.tables where table_name = 'file_page_links'",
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

const check = (index: number, label: string, ok: boolean, page: string): StepResult =>
  ({
    index,
    action: "check_amount",
    input: { label, formula: "1" },
    detail: ok ? "ok" : `Error: ${label} is wrong`,
    ok,
    page,
  }) as StepResult;

describe(
  "problem origin: new / existed before / came back",
  { skip: !ready && "TEST_DATABASE_URL not ready" },
  () => {
    let db: typeof import("../db/client").db;
    let schema: typeof import("../db/schema");
    let mem: typeof import("../runs/bug-memory");
    let impact: typeof import("../runs/impact");
    let report: typeof import("./run-report");
    let eq: typeof import("drizzle-orm").eq;
    const repoId = 9_500_000 + Math.floor(Math.random() * 99_999);

    const finish = async (pr: number, files: string[], steps: StepResult[]) => {
      const [r] = await db
        .insert(schema.runs)
        .values({
          flowName: "Checkout with a coupon",
          instructions: "x",
          baseUrl: "https://shop.test",
          repoId,
          prNumber: pr,
          headSha: `sha${pr}${Math.random()}`,
          status: "failed",
          changedFiles: files,
          steps,
        })
        .returning();
      // Same order as routes/runs.ts: problem memory first, then the impact record, then the report
      await mem.processRunBugs(r!.id, steps, null);
      await impact.recordImpact(r!.id, steps);
      const found = await mem.openBugsOfRun(r!.id);
      return { run: r!, found };
    };

    before(async () => {
      ({ db } = await import("../db/client"));
      schema = await import("../db/schema");
      mem = await import("../runs/bug-memory");
      impact = await import("../runs/impact");
      report = await import("./run-report");
      ({ eq } = await import("drizzle-orm"));
    });
    after(async () => {
      await db?.delete(schema.knownBugs).where(eq(schema.knownBugs.repoId, repoId));
      await db?.delete(schema.filePageLinks).where(eq(schema.filePageLinks.repoId, repoId));
      await db?.delete(schema.runs).where(eq(schema.runs.repoId, repoId));
      await (db as unknown as { $client?: { end(): Promise<void> } })?.$client?.end();
      const { redis } = await import("../redis");
      redis.disconnect();
      const { closeQueue } = await import("../queue");
      await closeQueue();
    });

    it("a problem first failing on this PR is new: the file with a matching name is a suspect, the others aren't", async () => {
      const { run, found } = await finish(
        11,
        ["src/cart/applyCoupon.ts", "src/footer/Links.tsx", "README.md"],
        [check(0, "Coupon total", false, "/checkout")],
      );
      const origins = await report.bugOrigins(run, found);
      assert.deepEqual(origins, [
        {
          target: "Coupon total",
          page: "/checkout",
          kind: "new",
          suspects: [{ file: "src/cart/applyCoupon.ts", why: ["name"] }],
        },
      ]);
      const body = report.renderResultComment(
        run,
        "failure",
        null,
        [],
        found,
        [],
        "en",
        [],
        origins,
        3,
      );
      assert.match(
        body,
        /🆕 \*\*New in this pull request:\*\* Coupon total on `\/checkout`\. Not seen in earlier tests\./,
      );
      assert.match(
        body,
        /Changed files that may cause it: `src\/cart\/applyCoupon\.ts` \(name matches\)/,
      );
      assert.doesNotMatch(body, /Links\.tsx/);
    });

    it("a folder that broke this page before becomes a suspect on a later PR; says so when nothing matches", async () => {
      // PR 11's problem was linked to the src/cart/ folder; PR 12 changes another file in the same folder
      const { run, found } = await finish(
        12,
        ["src/cart/summary.ts", "docs/notes.md"],
        [check(0, "Order total", false, "/checkout")],
      );
      const [o] = await report.bugOrigins(run, found);
      assert.equal(o!.kind, "new");
      assert.deepEqual(o!.suspects, [{ file: "src/cart/summary.ts", why: ["history"] }]);

      const { run: r2, found: f2 } = await finish(
        13,
        ["docs/a.md"],
        [check(0, "Tax line", false, "/invoice")],
      );
      const o2 = await report.bugOrigins(r2, f2);
      assert.deepEqual(o2[0]!.suspects, []);
      const body = report.renderResultComment(r2, "failure", null, [], f2, [], "en", [], o2, 1);
      assert.match(body, /None of the changed files clearly points to this page\./);
    });

    it("a problem found on another PR 'existed before'; one fixed and back again 'came back'", async () => {
      // "Coupon total" was found on PR 11; it still fails on PR 14
      const { run, found } = await finish(
        14,
        ["src/x.ts"],
        [check(0, "Coupon total", false, "/checkout")],
      );
      const [o] = await report.bugOrigins(run, found);
      assert.equal(o!.kind, "known");
      assert.deepEqual(o!.suspects, []);
      const tr = report.renderResultComment(run, "failure", null, [], found, [], "tr", [], [o!], 1);
      assert.match(tr, /📌 \*\*Bu PR'dan önce de vardı:\*\*/);

      // Fixed on PR 11, then came back on PR 15
      await finish(11, ["src/cart/applyCoupon.ts"], [check(0, "Coupon total", true, "/checkout")]);
      const back = await finish(15, ["src/y.ts"], [check(0, "Coupon total", false, "/checkout")]);
      const [b] = await report.bugOrigins(back.run, back.found);
      assert.equal(b!.kind, "came_back");
      // Not repeated if already written as "came back" under regression checks
      assert.deepEqual(
        await report.bugOrigins(back.run, back.found, [
          { target: "Coupon total", page: "/checkout", ok: false },
        ]),
        [],
      );
    });
  },
);
