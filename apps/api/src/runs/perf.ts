/**
 * Page performance: saves the pages the worker measured and compares them with previous tests
 * (rules: runs/perf-compare.ts). Warnings are written to the run; the PR comment and test page show them.
 */
import { and, desc, eq, inArray, isNull, ne, or } from "drizzle-orm";
import type { PagePerformance, PerfWarning } from "@detectline/shared";
import { db } from "../db/client";
import { pagePerf, runs } from "../db/schema";
import { comparePage } from "./perf-compare";

const BASELINE_SIZE = 5;
const MAX_WARNINGS = 8;

export async function recordPerformance(
  runId: string,
  pages: PagePerformance[],
): Promise<PerfWarning[]> {
  const [run] = await db
    .select({ repoId: runs.repoId, prNumber: runs.prNumber, device: runs.device })
    .from(runs)
    .where(eq(runs.id, runId));
  if (!run || !pages.length) return [];

  const warnings: PerfWarning[] = [];
  // Baselines only for repository-bound (GitHub) tests: other tests aren't compared
  if (run.repoId != null) {
    for (const p of pages) {
      const base = await db
        .select({ data: pagePerf.data })
        .from(pagePerf)
        .where(
          and(
            eq(pagePerf.repoId, run.repoId),
            eq(pagePerf.device, run.device),
            eq(pagePerf.path, p.path),
            // Earlier measurements of the same PR already contain this change
            run.prNumber != null
              ? or(isNull(pagePerf.prNumber), ne(pagePerf.prNumber, run.prNumber))
              : undefined,
          ),
        )
        .orderBy(desc(pagePerf.createdAt))
        .limit(BASELINE_SIZE);
      warnings.push(
        ...comparePage(
          p,
          base.map((b) => b.data),
        ),
      );
    }
  }

  await db.insert(pagePerf).values(
    pages.map((p) => ({
      runId,
      repoId: run.repoId,
      prNumber: run.prNumber,
      device: run.device,
      path: p.path,
      data: p,
    })),
  );
  const kept = warnings.slice(0, MAX_WARNINGS);
  await db
    .update(runs)
    .set({ perfWarnings: kept.length ? kept : null })
    .where(eq(runs.id, runId));
  return kept;
}

/** The run's measurements for the test page (in measurement order). */
export async function runPerformance(runId: string): Promise<PagePerformance[]> {
  const rows = await db
    .select({ data: pagePerf.data })
    .from(pagePerf)
    .where(inArray(pagePerf.runId, [runId]))
    .orderBy(pagePerf.createdAt);
  return rows.map((r) => r.data);
}
