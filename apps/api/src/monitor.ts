/**
 * Monitoring: when something breaks an email goes to ALERT_EMAIL, and "resolved" when it recovers.
 *
 * Checked every minute:
 *   - worker_down    no worker heartbeat in Redis (3 consecutive checks, so short restarts during
 *                    a deploy don't raise alarms)
 *   - queue_stalled  a run hasn't started for longer than QUEUE_STALL_MINUTES
 *   - run_errors     RUN_ERROR_THRESHOLD or more runs ended with an error on our side in the last 15 minutes
 *   - api_errors     API_ERROR_THRESHOLD or more 500 responses in the last 10 minutes (counted in index.ts)
 *   - backup_stale   the last database backup is older than BACKUP_STALE_HOURS (db-backup.ts)
 *
 * At most one email per hour for the same problem (Redis key). With ALERT_EMAIL empty problems are
 * only logged.
 */
import { and, asc, eq, gt, lt, sql } from "drizzle-orm";
import type { FastifyBaseLogger } from "fastify";
import { WORKER_HEARTBEAT_PREFIX, type WorkerHeartbeat } from "@detectline/shared";
import { db } from "./db/client";
import { runs, teams } from "./db/schema";
import { env } from "./env";
import { sendOpsAlertEmail } from "./mailer";
import { apiErrorProblem } from "./api-errors";
import { BACKUP_STALE_HOURS, backupEnabled, lastBackupAt } from "./db-backup";
import { redis } from "./redis";
import { blockRuns } from "./teams/run-block";

const INTERVAL_MS = 60 * 1000;
export const QUEUE_STALL_MINUTES = 15;
export const RUN_ERROR_THRESHOLD = 3;
const WORKER_DOWN_CHECKS = 3;
const ALERT_REPEAT_SECONDS = 60 * 60;

export type AlertKind =
  "worker_down" | "queue_stalled" | "run_errors" | "api_errors" | "backup_stale";

export interface Problem {
  kind: AlertKind;
  message: string;
}

export async function workerHeartbeats(): Promise<WorkerHeartbeat[]> {
  const keys: string[] = [];
  let cursor = "0";
  do {
    const [next, batch] = await redis.scan(
      cursor,
      "MATCH",
      `${WORKER_HEARTBEAT_PREFIX}*`,
      "COUNT",
      100,
    );
    cursor = next;
    keys.push(...batch);
  } while (cursor !== "0" && keys.length < 1000);
  if (keys.length === 0) return [];
  const values = await redis.mget(keys);
  return values.flatMap((v) => {
    try {
      return v ? [JSON.parse(v) as WorkerHeartbeat] : [];
    } catch {
      return [];
    }
  });
}

/** Current problems from the database and Redis (no consecutive counting here except worker_down). */
export async function findProblems(now = new Date()): Promise<{
  problems: Problem[];
  workersAlive: number;
  /** Age (min) of the oldest run waiting longer than QUEUE_STALL_MINUTES; null if none. */
  oldestQueuedMinutes: number | null;
}> {
  const problems: Problem[] = [];
  const beats = await workerHeartbeats();
  if (beats.length === 0) {
    problems.push({
      kind: "worker_down",
      message:
        "No worker is running: no heartbeat in Redis for over a minute. Runs wait in the queue until a worker starts.",
    });
  }

  const stallBefore = new Date(now.getTime() - QUEUE_STALL_MINUTES * 60 * 1000);
  let oldestQueuedMinutes: number | null = null;
  const [stalled] = await db
    .select({ n: sql<number>`count(*)::int`, oldest: sql<Date>`min(${runs.createdAt})` })
    .from(runs)
    .where(and(eq(runs.status, "queued"), lt(runs.createdAt, stallBefore)));
  if (stalled && stalled.n > 0) {
    const busy = beats.reduce((a, b) => a + b.active, 0);
    const slots = beats.reduce((a, b) => a + b.concurrency, 0);
    const mins = Math.round((now.getTime() - new Date(stalled.oldest).getTime()) / 60000);
    oldestQueuedMinutes = mins;
    problems.push({
      kind: "queue_stalled",
      message:
        `${stalled.n} run(s) have been waiting to start for over ${QUEUE_STALL_MINUTES} minutes (oldest: ${mins} min). ` +
        (beats.length
          ? `Workers: ${beats.length}, busy slots ${busy}/${slots}.`
          : "No worker is running."),
    });
  }

  const errorsSince = new Date(now.getTime() - 15 * 60 * 1000);
  const errored = await db
    .select({ id: runs.id, summary: runs.summary })
    .from(runs)
    .where(and(eq(runs.status, "error"), gt(runs.finishedAt, errorsSince)))
    .orderBy(asc(runs.finishedAt));
  if (errored.length >= RUN_ERROR_THRESHOLD) {
    const last = errored[errored.length - 1]!;
    problems.push({
      kind: "run_errors",
      message: `${errored.length} runs ended with an internal error in the last 15 minutes. Last: run ${last.id}: ${(last.summary ?? "").slice(0, 300)}`,
    });
  }

  const api = apiErrorProblem(now.getTime());
  if (api) problems.push(api);

  // Backup: on, but the last successful backup is too old (or none and the api has been up over a day)
  if (backupEnabled()) {
    const last = await lastBackupAt().catch(() => undefined);
    if (last !== undefined) {
      const ageH = last ? (now.getTime() - last.getTime()) / 3_600_000 : null;
      const upH = process.uptime() / 3600;
      if (
        (ageH !== null && ageH > BACKUP_STALE_HOURS) ||
        (ageH === null && upH > BACKUP_STALE_HOURS)
      ) {
        problems.push({
          kind: "backup_stale",
          message:
            ageH === null
              ? "No database backup has been uploaded to R2 yet. Check the api logs for pg_dump or R2 errors."
              : `The last database backup is ${Math.round(ageH)} hours old. Check the api logs for pg_dump or R2 errors.`,
        });
      }
    }
  }
  return { problems, workersAlive: beats.length, oldestQueuedMinutes };
}

const alertedKey = (kind: AlertKind) => `detectline:alert:${kind}`;

const SUBJECT: Record<AlertKind, string> = {
  worker_down: "Worker is down",
  queue_stalled: "Runs are stuck in the queue",
  run_errors: "Runs are failing with internal errors",
  api_errors: "The api is returning errors",
  backup_stale: "Database backups have stopped",
};

async function send(log: FastifyBaseLogger, subject: string, text: string) {
  if (!env.alertEmail) {
    log.warn({ subject, text }, "Monitoring alert (ALERT_EMAIL empty, no email sent)");
    return;
  }
  await sendOpsAlertEmail(env.alertEmail, `[Detectline] ${subject}`, text);
}

/**
 * One round: alerts for new problems (at most hourly), "resolved" for ones that ended.
 * worker_down only counts after WORKER_DOWN_CHECKS rounds in a row.
 */
export function createMonitor(log: FastifyBaseLogger) {
  let workerDownStreak = 0;
  return async function tick(now = new Date()): Promise<Problem[]> {
    const { problems: found } = await findProblems(now);
    workerDownStreak = found.some((p) => p.kind === "worker_down") ? workerDownStreak + 1 : 0;
    const problems = found.filter(
      (p) => p.kind !== "worker_down" || workerDownStreak >= WORKER_DOWN_CHECKS,
    );
    const active = new Set(problems.map((p) => p.kind));
    for (const p of problems) {
      // NX: no repeat if an alert for this problem went out in the last hour
      const fresh = await redis.set(
        alertedKey(p.kind),
        now.toISOString(),
        "EX",
        ALERT_REPEAT_SECONDS,
        "NX",
      );
      log.warn({ kind: p.kind }, p.message);
      if (fresh)
        await send(log, SUBJECT[p.kind], `${p.message}\n\nChecked at ${now.toISOString()}.`);
    }
    for (const kind of Object.keys(SUBJECT) as AlertKind[]) {
      if (active.has(kind)) continue;
      // worker_down doesn't count as "resolved" before the consecutive count fills
      if (kind === "worker_down" && workerDownStreak > 0) continue;
      const removed = await redis.del(alertedKey(kind));
      if (removed) {
        await send(
          log,
          `Resolved: ${SUBJECT[kind].toLowerCase()}`,
          `Back to normal at ${now.toISOString()}.`,
        );
      }
    }
    return problems;
  };
}

export function startMonitor(log: FastifyBaseLogger): () => void {
  const tick = createMonitor(log);
  let busy = false;
  const run = async () => {
    if (busy) return;
    busy = true;
    try {
      await tick();
    } catch (err) {
      log.error({ err }, "Monitoring round error");
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(run, INTERVAL_MS);
  timer.unref();
  void run();
  return () => clearInterval(timer);
}
