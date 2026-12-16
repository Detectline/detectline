/**
 * Scheduled tests on the live site: at most 10 flows per project, run on the live URL at an
 * interval (from hourly to weekly). Unlike PR tests there's no approval and no code change; they
 * run on the team's Anthropic key.
 *
 * Due tests are picked every minute (FOR UPDATE SKIP LOCKED: several api replicas don't start the
 * same test twice). Without an Anthropic key the test is skipped ("no_key"); if the team's monthly
 * limit is reached it is "limit". A run that finds a problem goes to the project's notifications
 * (Slack, email) when routes/runs.ts processes the result.
 */
import type { FastifyBaseLogger } from "fastify";
import { and, asc, eq, lte } from "drizzle-orm";
import { assertPublicUrl } from "@detectline/shared/net";
import type { RunDevice } from "@detectline/shared";
import { db } from "../db/client";
import { runsBlocked } from "../teams/run-block";
import { scheduledTests } from "../db/schema";
import { estimateForRepo, holdEstimate, lockTeam, modelBudgetFor } from "../costs";
import { repoModelTier } from "../github/approvals";
import { hasModelKey } from "../teams/model-key";
import { checkTeamLimit } from "../teams/spend-limits";
import { enqueueRun, insertRun, type NewRun } from "./create";

export const SCHEDULE_INTERVALS = [1, 6, 12, 24, 168] as const;
export const MAX_SCHEDULES_PER_REPO = 10;
const BATCH = 20;
const HOUR_MS = 3_600_000;

type Due = typeof scheduledTests.$inferSelect;

/** The next run time: one interval later (missed rounds don't pile up). */
export const nextRunAfter = (now: Date, intervalHours: number) =>
  new Date(now.getTime() + intervalHours * HOUR_MS);

/** Starts a due test. Returns the run id or the reason it didn't start. */
async function startOne(
  t: Due,
  now: Date,
  log: Pick<FastifyBaseLogger, "error" | "info">,
): Promise<{ runId: string; input: NewRun } | { skipped: string }> {
  // Is the address still on the public internet (DNS may have changed)
  try {
    await assertPublicUrl(t.url);
  } catch {
    await db
      .update(scheduledTests)
      .set({ lastStatus: "error", lastRunAt: now, nextRunAt: nextRunAfter(now, t.intervalHours) })
      .where(eq(scheduledTests.id, t.id));
    return { skipped: "url_not_allowed" };
  }
  if (!(await hasModelKey(t.teamId))) {
    await db
      .update(scheduledTests)
      .set({ lastStatus: "no_key", lastRunAt: now, nextRunAt: nextRunAfter(now, t.intervalHours) })
      .where(eq(scheduledTests.id, t.id));
    return { skipped: "no_key" };
  }
  const model = await repoModelTier(t.repoId);
  const { estimateUsd } = await estimateForRepo(t.repoId, model);
  const input: NewRun = {
    baseUrl: t.url,
    flow: { name: t.name, instructions: t.instructions },
    teamId: t.teamId,
    userId: t.createdBy,
    trigger: "schedule",
    triggeredBy: "schedule",
    repoId: t.repoId,
    repoFullName: t.repoFullName,
    scheduledTestId: t.id,
    device: t.device as RunDevice,
    model,
    modelBudgetUsd: modelBudgetFor(estimateUsd),
  };
  const result = await db.transaction(async (tx) => {
    await lockTeam(tx, t.teamId);
    if (await runsBlocked(t.teamId, tx)) return { blocked: true as const };
    const limit = await checkTeamLimit(tx, { teamId: t.teamId, amountUsd: estimateUsd }, now);
    if (!limit.ok) return { overLimit: true as const };
    const run = await insertRun(input, tx);
    await holdEstimate(tx, { runId: run.id, amountUsd: estimateUsd });
    await tx
      .update(scheduledTests)
      .set({
        lastRunId: run.id,
        // While the run is in progress the status is read from the run (GET); the result is written when it ends
        lastStatus: null,
        lastRunAt: now,
        nextRunAt: nextRunAfter(now, t.intervalHours),
      })
      .where(eq(scheduledTests.id, t.id));
    return { runId: run.id };
  });
  if ("blocked" in result) {
    // The team's tests are blocked (teams/run-block.ts): skipped this time, checked again next time
    await db
      .update(scheduledTests)
      .set({ lastStatus: "blocked", lastRunAt: now, nextRunAt: nextRunAfter(now, t.intervalHours) })
      .where(eq(scheduledTests.id, t.id));
    return { skipped: "blocked" };
  }
  if ("overLimit" in result) {
    await db
      .update(scheduledTests)
      .set({ lastStatus: "limit", lastRunAt: now, nextRunAt: nextRunAfter(now, t.intervalHours) })
      .where(eq(scheduledTests.id, t.id));
    return { skipped: "limit" };
  }
  return { runId: result.runId!, input };
}

/** Starts due tests; returns the number of runs started. */
export async function runDueSchedules(
  now = new Date(),
  log: Pick<FastifyBaseLogger, "error" | "info"> = console,
): Promise<number> {
  // Claim the due ones: they're pushed to their next time right away, so another api replica or
  // the next round doesn't pick the same ones
  const due = await db.transaction(async (tx) => {
    const rows = await tx
      .select()
      .from(scheduledTests)
      .where(and(eq(scheduledTests.enabled, true), lte(scheduledTests.nextRunAt, now)))
      .orderBy(asc(scheduledTests.nextRunAt))
      .limit(BATCH)
      .for("update", { skipLocked: true });
    for (const r of rows) {
      await tx
        .update(scheduledTests)
        .set({ nextRunAt: nextRunAfter(now, r.intervalHours) })
        .where(eq(scheduledTests.id, r.id));
    }
    return rows;
  });
  let started = 0;
  for (const t of due) {
    try {
      const r = await startOne(t, now, log);
      if ("runId" in r) {
        await enqueueRun(r.runId, r.input);
        started += 1;
      }
    } catch (err) {
      log.error({ err, schedule: t.id }, "Couldn't start the scheduled test");
    }
  }
  if (started) log.info({ started }, "Scheduled tests started");
  return started;
}

/** Run finished: the test's last status (when routes/runs.ts processes the result). */
export async function recordScheduledResult(runId: string, status: string): Promise<void> {
  await db
    .update(scheduledTests)
    .set({
      lastStatus:
        status === "passed" || status === "failed" || status === "incomplete" ? status : "error",
      updatedAt: new Date(),
    })
    .where(eq(scheduledTests.lastRunId, runId));
}

/** Every minute: due tests. */
export function startScheduleRunner(log: FastifyBaseLogger): () => void {
  let busy = false;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      await runDueSchedules(new Date(), log);
    } catch (err) {
      log.error({ err }, "Scheduled test round failed");
    } finally {
      busy = false;
    }
  }, 60_000);
  timer.unref();
  return () => clearInterval(timer);
}
