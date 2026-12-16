/**
 * The team's retention period (teams.retention_days): details of finished tests past it are
 * deleted. Deleted: screenshots (visual comparison screenshots included), video, training trace,
 * steps, summary and reproduction/accessibility/visual change results. The run row (status,
 * project, date, cost) stays for usage history; content_purged_at is set.
 *
 * Hourly, at most BATCH runs per team. Teams without a setting are left alone (videos are still
 * deleted after 14 days: videos-cleanup.ts).
 */
import { rm, unlink } from "node:fs/promises";
import path from "node:path";
import type { FastifyBaseLogger } from "fastify";
import { and, eq, inArray, isNotNull, isNull, lt } from "drizzle-orm";
import { db } from "../db/client";
import { pageSnapshots, runs, teams } from "../db/schema";
import { env } from "../env";

export const RETENTION_DAYS = [30, 90, 365] as const;
const BATCH = 200;
const INTERVAL_MS = 60 * 60 * 1000;
const DONE = ["passed", "failed", "error", "incomplete", "cancelled"];

/** Deletes a run's files (silently skips missing ones). */
async function removeFiles(runId: string) {
  // The id is a uuid so it can't escape the directory; the path is still resolved and checked
  const inside = (dir: string, name: string) => {
    const p = path.resolve(dir, name);
    if (!p.startsWith(path.resolve(dir) + path.sep)) throw new Error("bad path");
    return p;
  };
  await rm(inside(env.screenshotsDir, runId), { recursive: true, force: true });
  await unlink(inside(env.videosDir, `${runId}.webm`)).catch(() => {});
  await unlink(inside(env.tracesDir, `${runId}.jsonl`)).catch(() => {});
}

/** Deletes details of expired runs; returns the number of runs purged. */
export async function purgeExpiredRuns(now = new Date()): Promise<number> {
  const withRetention = await db
    .select({ id: teams.id, days: teams.retentionDays })
    .from(teams)
    .where(isNotNull(teams.retentionDays));
  let purged = 0;
  for (const t of withRetention) {
    const cutoff = new Date(now.getTime() - t.days! * 86_400_000);
    const due = await db
      .select({ id: runs.id })
      .from(runs)
      .where(
        and(
          eq(runs.teamId, t.id),
          lt(runs.createdAt, cutoff),
          isNull(runs.contentPurgedAt),
          inArray(runs.status, DONE),
        ),
      )
      .limit(BATCH);
    for (const r of due) {
      await removeFiles(r.id);
      await db.delete(pageSnapshots).where(eq(pageSnapshots.runId, r.id));
      await db
        .update(runs)
        .set({
          steps: [],
          summary: null,
          changedFiles: null,
          videoKey: null,
          reproduction: null,
          accessibility: [],
          visualChanges: [],
          perfWarnings: [],
          contentPurgedAt: now,
        })
        .where(eq(runs.id, r.id));
      purged++;
    }
  }
  return purged;
}

export function startRetentionCleanup(log: FastifyBaseLogger): () => void {
  const run = () =>
    purgeExpiredRuns()
      .then((n) => n && log.info({ purged: n }, "Deleted test details past the retention period"))
      .catch((err: unknown) => log.error({ err }, "Retention cleanup failed"));
  const timer = setInterval(run, INTERVAL_MS);
  timer.unref();
  void run();
  return () => clearInterval(timer);
}
