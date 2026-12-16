/**
 * Problem memory and regression checks (known_bugs).
 *
 * When a test finishes (passed or found a problem) its check steps are examined. Key: check type +
 * label/text + page. Within one test the last result for a key wins (the agent may have fixed its
 * own mistake and checked again).
 *   - Last result failed: a new problem is recorded as "open". A previously "fixed" problem that
 *     fails again "came back": it's "open" again and its regression count goes up. A problem the
 *     user marked a false alarm (dismissed) that fails again keeps the mark but is counted (a "marked
 *     as a false alarm, failed again" line in the PR comment); a mark older than 30 days drops and
 *     the problem is "open" again.
 *   - Last result passed: an open problem for the key becomes "fixed" if it's in the main code (one
 *     of the PRs it was seen on merged) or was found on the same PR. A problem found on another,
 *     unmerged PR doesn't count as fixed just because it's absent here: it may still be on that
 *     PR's branch.
 *   - If a check marked as a false alarm passes after the code changed (on a commit other than the
 *     one where it last failed), the mark was wrong: the problem was real and got fixed. It becomes
 *     "fixed" and the mark counts as overturned (dismissalOverturned; runs/dismissals.ts).
 * The 5 most recently fixed problems are given to the agent in later tests (B1..B5); if the agent's
 * path goes through that page it repeats the same check once and reports its id as recheck.
 * Only problems seen solely on PRs that closed without merging are deleted (never in the main code).
 */
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { KnownBug, RunReproduction, StepResult } from "@detectline/shared";
import { db } from "../db/client";
import { knownBugs, runs, type KnownBugRow } from "../db/schema";
import { finalChecks, normTarget } from "./bug-keys";
import { reproducedKeys } from "./dismissals";

const BUGS_TO_AGENT = 5;
/** A false-alarm mark drops after this many days: it isn't told to the agent and the problem reopens if it fails. */
export const DISMISS_TTL_DAYS = 30;
const dismissExpired = (b: KnownBugRow, now: Date) =>
  now.getTime() - (b.dismissedAt ?? b.lastSeenAt).getTime() > DISMISS_TTL_DAYS * 86_400_000;

export interface BugUpdate {
  opened: number;
  regressed: number;
  fixed: number;
}

/** Applies the test's check results to the repository's problem memory. */
export async function processRunBugs(
  runId: string,
  steps: StepResult[],
  reproduction?: RunReproduction | null,
): Promise<BugUpdate> {
  const out: BugUpdate = { opened: 0, regressed: 0, fixed: 0 };
  const [run] = await db
    .select({ repoId: runs.repoId, prNumber: runs.prNumber, headSha: runs.headSha })
    .from(runs)
    .where(eq(runs.id, runId));
  if (!run?.repoId || !run.prNumber) return out;
  const { repoId, prNumber } = run;
  const outcomes = finalChecks(steps);
  if (!outcomes.length) return out;
  const repro = reproducedKeys(steps, reproduction);

  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${repoId}::bigint)`);
    for (const o of outcomes) {
      const key = and(
        eq(knownBugs.repoId, repoId),
        eq(knownBugs.check, o.check),
        eq(knownBugs.targetNorm, normTarget(o.target)),
        eq(knownBugs.page, o.page),
      );
      const [existing] = await tx.select().from(knownBugs).where(key);
      const now = new Date();
      const seenInPrs = existing
        ? existing.seenInPrs.includes(prNumber)
          ? existing.seenInPrs
          : [...existing.seenInPrs, prNumber].slice(-50)
        : [prNumber];

      const reproduced = repro.has(`${o.check}|${normTarget(o.target)}|${o.page}`);
      if (!o.ok) {
        if (!existing) {
          await tx.insert(knownBugs).values({
            repoId,
            check: o.check,
            target: o.target,
            targetNorm: normTarget(o.target),
            page: o.page,
            description: o.detail,
            status: "open",
            prNumber,
            seenInPrs,
            firstRunId: runId,
            lastRunId: runId,
            lastReproduced: reproduced,
          });
          out.opened += 1;
        } else if (existing.status === "dismissed" && !dismissExpired(existing, now)) {
          // The mark stays but the problem failed again: counted, shown on its own line in the PR comment
          await tx
            .update(knownBugs)
            .set({
              description: o.detail,
              seenInPrs,
              lastRunId: runId,
              lastSeenAt: now,
              lastReproduced: reproduced,
              occurrences: existing.occurrences + 1,
              failedAfterDismissal: existing.failedAfterDismissal + 1,
            })
            .where(eq(knownBugs.id, existing.id));
        } else if (existing.status === "dismissed") {
          // The mark is older than 30 days: it drops and the problem reopens
          await tx
            .update(knownBugs)
            .set({
              status: "open",
              description: o.detail,
              seenInPrs,
              lastRunId: runId,
              lastSeenAt: now,
              lastReproduced: reproduced,
              occurrences: existing.occurrences + 1,
              dismissedAt: null,
              dismissedBy: null,
              dismissedDespiteRepro: false,
              failedAfterDismissal: 0,
            })
            .where(eq(knownBugs.id, existing.id));
          out.opened += 1;
        } else {
          const cameBack = existing.status === "fixed";
          await tx
            .update(knownBugs)
            .set({
              status: "open",
              description: o.detail,
              seenInPrs,
              lastRunId: runId,
              lastSeenAt: now,
              lastReproduced: reproduced,
              occurrences: existing.occurrences + 1,
              ...(cameBack ? { regressions: existing.regressions + 1 } : {}),
            })
            .where(eq(knownBugs.id, existing.id));
          if (cameBack) out.regressed += 1;
        }
      } else if (
        existing?.status === "dismissed" &&
        (existing.inMain || existing.seenInPrs.includes(prNumber)) &&
        run.headSha &&
        (await shaOf(tx, existing.lastRunId)) !== run.headSha
      ) {
        // A check marked as a false alarm passed after a code change: the problem was real and got fixed
        await tx
          .update(knownBugs)
          .set({
            status: "fixed",
            fixedRunId: runId,
            fixedAt: now,
            seenInPrs,
            lastRunId: runId,
            dismissalOverturned: true,
          })
          .where(eq(knownBugs.id, existing.id));
        out.fixed += 1;
      } else if (
        existing?.status === "open" &&
        (existing.inMain || existing.seenInPrs.includes(prNumber))
      ) {
        await tx
          .update(knownBugs)
          .set({ status: "fixed", fixedRunId: runId, fixedAt: now, seenInPrs, lastRunId: runId })
          .where(eq(knownBugs.id, existing.id));
        out.fixed += 1;
      }
    }
  });
  return out;
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
async function shaOf(tx: Tx, runId: string | null): Promise<string | null> {
  if (!runId) return null;
  const [r] = await tx.select({ sha: runs.headSha }).from(runs).where(eq(runs.id, runId));
  return r?.sha ?? null;
}

/** PR merged: open problems seen on it are now in the main code. */
export async function markPrBugsInMain(repoId: number, prNumber: number): Promise<number> {
  const rows = await db
    .update(knownBugs)
    .set({ inMain: true })
    .where(
      and(
        eq(knownBugs.repoId, repoId),
        eq(knownBugs.status, "open"),
        sql`${prNumber} = any(${knownBugs.seenInPrs})`,
      ),
    )
    .returning({ id: knownBugs.id });
  return rows.length;
}

/** Regression list for the agent: the 5 most recently fixed problems. */
export async function getBugsForAgent(repoId: number): Promise<KnownBug[]> {
  const rows = await db
    .select()
    .from(knownBugs)
    .where(and(eq(knownBugs.repoId, repoId), eq(knownBugs.status, "fixed")))
    .orderBy(desc(knownBugs.fixedAt))
    .limit(BUGS_TO_AGENT);
  return rows.map((r, i) => ({
    ref: `B${i + 1}`,
    id: r.id,
    page: r.page,
    check: r.check === "assert_text_absent" ? "assert_text (negate)" : r.check,
    target: r.target,
    description: `It once failed: ${r.description}`.slice(0, 400),
  }));
}

/** False-alarm list for the agent: the 5 findings the user most recently marked "not a bug". */
export async function getFalseAlarmsForAgent(repoId: number): Promise<KnownBug[]> {
  const rows = await db
    .select()
    .from(knownBugs)
    .where(
      and(
        eq(knownBugs.repoId, repoId),
        eq(knownBugs.status, "dismissed"),
        // Marks older than 30 days aren't told to the agent (DISMISS_TTL_DAYS)
        sql`coalesce(${knownBugs.dismissedAt}, ${knownBugs.lastSeenAt}) > now() - make_interval(days => ${DISMISS_TTL_DAYS})`,
      ),
    )
    .orderBy(desc(knownBugs.lastSeenAt))
    .limit(BUGS_TO_AGENT);
  return rows.map((r, i) => ({
    ref: `F${i + 1}`,
    id: r.id,
    page: r.page,
    check: r.check === "assert_text_absent" ? "assert_text (negate)" : r.check,
    target: r.target,
    description: `Reported before as: ${r.description}`.slice(0, 400),
  }));
}

/** Problems previously marked as false alarms that failed again in this test (own line in the PR comment). */
export async function dismissedFailingInRun(runId: string): Promise<KnownBugRow[]> {
  return db
    .select()
    .from(knownBugs)
    .where(and(eq(knownBugs.lastRunId, runId), eq(knownBugs.status, "dismissed")))
    .orderBy(knownBugs.createdAt);
}

/** Problems found in this test that are still open (the "false alarm" checkboxes in the PR comment). */
export async function openBugsOfRun(runId: string): Promise<KnownBugRow[]> {
  return db
    .select()
    .from(knownBugs)
    .where(and(eq(knownBugs.lastRunId, runId), eq(knownBugs.status, "open")))
    .orderBy(knownBugs.createdAt);
}

/** PR closed without merging: problems seen only on that PR are deleted. */
export async function dropPrBugs(repoId: number, prNumber: number): Promise<number> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${repoId}::bigint)`);
    await tx
      .update(knownBugs)
      .set({ seenInPrs: sql`array_remove(${knownBugs.seenInPrs}, ${prNumber}::integer)` })
      .where(and(eq(knownBugs.repoId, repoId), sql`${prNumber} = any(${knownBugs.seenInPrs})`));
    const gone = await tx
      .delete(knownBugs)
      .where(
        and(
          eq(knownBugs.repoId, repoId),
          sql`cardinality(${knownBugs.seenInPrs}) = 0`,
          sql`${knownBugs.status} <> 'dismissed'`,
        ),
      )
      .returning({ id: knownBugs.id });
    return gone.length;
  });
}

export async function listBugs(repoId: number): Promise<KnownBugRow[]> {
  return db
    .select()
    .from(knownBugs)
    .where(eq(knownBugs.repoId, repoId))
    .orderBy(
      sql`case ${knownBugs.status} when 'open' then 0 when 'fixed' then 1 else 2 end`,
      desc(knownBugs.lastSeenAt),
    );
}

/**
 * User: false alarm (dismissed) or undo (open). Who marked it and whether the problem had reproduced
 * at that moment are saved (runs/dismissals.ts). null if there's no such problem.
 */
export async function setBugStatus(
  repoId: number,
  id: string,
  status: "dismissed" | "open",
  by?: string,
): Promise<KnownBugRow | null> {
  const values =
    status === "dismissed"
      ? {
          status,
          dismissedAt: new Date(),
          dismissedBy: by?.slice(0, 120) ?? null,
          dismissedDespiteRepro: sql`${knownBugs.lastReproduced}`,
          dismissalOverturned: false,
          failedAfterDismissal: 0,
        }
      : { status, dismissedAt: null, dismissedBy: null, dismissedDespiteRepro: false };
  const [row] = await db
    .update(knownBugs)
    .set(values)
    .where(and(eq(knownBugs.id, id), eq(knownBugs.repoId, repoId)))
    .returning();
  return row ?? null;
}

/** For the PR comment: the regression checks done in the test and their results. */
export async function rechecksOf(steps: StepResult[]) {
  const ids = [
    ...new Set(
      steps.map((s) => s.input?.recheckOf).filter((v): v is string => typeof v === "string"),
    ),
  ];
  if (!ids.length) return [];
  const rows = await db.select().from(knownBugs).where(inArray(knownBugs.id, ids));
  return ids.flatMap((id) => {
    const bug = rows.find((r) => r.id === id);
    const last = [...steps].reverse().find((s) => s.input?.recheckOf === id);
    return bug && last
      ? [{ target: bug.target, page: bug.page, ok: last.ok, step: last.index }]
      : [];
  });
}
