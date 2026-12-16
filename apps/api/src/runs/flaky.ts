/**
 * Flaky checks: the same check on the same page, device and project is flaky if in the last 30 days
 * it both passed and failed and its result changed at least twice (like passed → failed → passed).
 * These usually come from timing or changing data; the team can look at them first and harden the
 * test or the page.
 *
 * The check's id is the same as in problem memory (bug-keys.ts finalChecks): check type, target and
 * page. The project page lists them; the PR comment notes when a failing check is flaky.
 */
import type { StepResult } from "@detectline/shared";
import { and, desc, eq, gte, inArray, isNull } from "drizzle-orm";
import { db } from "../db/client";
import { runs } from "../db/schema";
import { finalChecks, normTarget } from "./bug-keys";

export const FLAKY_WINDOW_DAYS = 30;
const MAX_RUNS = 300;

export interface FlakyCheck {
  key: string;
  check: string;
  target: string;
  page: string;
  device: string;
  passed: number;
  failed: number;
  /** How many times the result changed (passed → failed or the reverse) */
  flips: number;
  lastRunId: string;
  lastFailedRunId: string | null;
  lastAt: string;
}

export interface RunHistory {
  id: string;
  device: string;
  at: Date;
  steps: StepResult[];
}

export const checkKey = (device: string, check: string, target: string, page: string) =>
  `${device}|${check}|${normTarget(target)}|${page}`;

/** Finds flaky checks from test history (pure function). */
export function computeFlaky(history: RunHistory[]): FlakyCheck[] {
  const byKey = new Map<string, FlakyCheck & { lastOk: boolean | null }>();
  for (const run of [...history].sort((a, b) => a.at.getTime() - b.at.getTime())) {
    for (const c of finalChecks(run.steps)) {
      const key = checkKey(run.device, c.check, c.target, c.page);
      const cur = byKey.get(key) ?? {
        key,
        check: c.check,
        target: c.target,
        page: c.page,
        device: run.device,
        passed: 0,
        failed: 0,
        flips: 0,
        lastRunId: run.id,
        lastFailedRunId: null,
        lastAt: run.at.toISOString(),
        lastOk: null,
      };
      if (cur.lastOk !== null && cur.lastOk !== c.ok) cur.flips++;
      cur.lastOk = c.ok;
      if (c.ok) cur.passed++;
      else {
        cur.failed++;
        cur.lastFailedRunId = run.id;
      }
      cur.lastRunId = run.id;
      cur.lastAt = run.at.toISOString();
      byKey.set(key, cur);
    }
  }
  return [...byKey.values()]
    .filter((c) => c.passed > 0 && c.failed > 0 && c.flips >= 2)
    .map(({ lastOk: _lastOk, ...c }) => c)
    .sort((a, b) => b.flips - a.flips || b.lastAt.localeCompare(a.lastAt));
}

/** The project's flaky checks in the last 30 days. */
export async function projectFlaky(repoId: number, now = new Date()): Promise<FlakyCheck[]> {
  const since = new Date(now.getTime() - FLAKY_WINDOW_DAYS * 86_400_000);
  const rows = await db
    .select({ id: runs.id, device: runs.device, at: runs.createdAt, steps: runs.steps })
    .from(runs)
    .where(
      and(
        eq(runs.repoId, repoId),
        gte(runs.createdAt, since),
        inArray(runs.status, ["passed", "failed"]),
        isNull(runs.contentPurgedAt),
      ),
    )
    .orderBy(desc(runs.createdAt))
    .limit(MAX_RUNS);
  return computeFlaky(rows.map((r) => ({ ...r, steps: r.steps ?? [] })));
}
