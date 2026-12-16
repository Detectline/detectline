/**
 * Stuck-run sweeper.
 *
 * If the worker crashes or can't reach the api, a run stays "running" forever (or "queued" if it
 * never starts). Every minute such runs are marked "error".
 *
 * Several api replicas are fine: the update is conditional, so two replicas can't close the same run.
 */
import { and, eq, isNull, lt, or } from "drizzle-orm";
import type { FastifyBaseLogger } from "fastify";
import { db } from "./db/client";
import { runs } from "./db/schema";
import { env } from "./env";
import { reportInBackground, reportRunFinished } from "./github/run-report";

// Margin added to the worker's time limit: time to close the browser and send the result
const GRACE_MS = 2 * 60 * 1000;
const INTERVAL_MS = 60 * 1000;

/**
 * Marks expired "running" and long "queued" runs as "error".
 * Returns the ids of the closed runs (for the GitHub report).
 */
export async function sweepStuckRuns(
  now = new Date(),
): Promise<{ running: string[]; queued: string[] }> {
  const runningBefore = new Date(now.getTime() - env.runTimeoutMs - GRACE_MS);
  const queuedBefore = new Date(now.getTime() - env.runQueuedTimeoutMs);

  const running = await db
    .update(runs)
    .set({
      status: "error",
      summary: "Timed out: the worker did not report a result.",
      finishedAt: now,
      updatedAt: now,
    })
    .where(
      and(
        eq(runs.status, "running"),
        // Empty for runs started before the started_at column existed: updated_at is used
        or(
          lt(runs.startedAt, runningBefore),
          and(isNull(runs.startedAt), lt(runs.updatedAt, runningBefore)),
        ),
      ),
    )
    .returning({ id: runs.id });

  const queued = await db
    .update(runs)
    .set({
      status: "error",
      summary: "The run was never picked up by a worker.",
      finishedAt: now,
      updatedAt: now,
    })
    .where(and(eq(runs.status, "queued"), lt(runs.createdAt, queuedBefore)))
    .returning({ id: runs.id });

  return { running: running.map((r) => r.id), queued: queued.map((r) => r.id) };
}

/** Runs the sweeper every minute; reports closed runs to the PR. */
export function startSweeper(log: FastifyBaseLogger): () => void {
  let busy = false;
  const tick = async () => {
    if (busy) return; // don't overlap if the previous round is still running
    busy = true;
    try {
      const n = await sweepStuckRuns();
      if (n.running.length || n.queued.length) log.warn(n, "Closed stuck runs");
      // For GitHub runs close the check and report to the PR
      for (const id of n.running) {
        reportInBackground(log, "timeout", () => reportRunFinished(id, { timedOut: true }));
      }
      for (const id of n.queued) {
        reportInBackground(log, "never started", () => reportRunFinished(id));
      }
    } catch (err) {
      log.error({ err }, "Run sweeper error");
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(tick, INTERVAL_MS);
  timer.unref();
  void tick();
  return () => clearInterval(timer);
}
