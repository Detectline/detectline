/**
 * Training traces (TRACES_DIR/<runId>.jsonl) are kept on disk for at most 7 days; old files are
 * deleted hourly.
 *
 * With R2 on (trace-store.ts) the disk is only a buffer: before an expired file is deleted it's
 * checked to be in R2, and uploaded if not. If R2 is unreachable the file isn't deleted and it's
 * retried next round (so no data is lost). Traces collected earlier from a repository that later
 * opted out are uploaded too: the data up to that point stays.
 */
import { readdir, readFile, stat, unlink } from "node:fs/promises";
import path from "node:path";
import type { FastifyBaseLogger } from "fastify";
import { inArray } from "drizzle-orm";
import { env } from "./env";

export const TRACE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const INTERVAL_MS = 60 * 60 * 1000;
const TRACE_FILE_RE = /^([0-9a-f-]{36})\.jsonl$/i;

/** Makes sure an expired trace is in durable storage; true if it can be deleted. */
export type EnsureStored = (runId: string, body: () => Promise<string>) => Promise<boolean>;

export async function deleteOldTraces(
  dir = env.tracesDir,
  now = Date.now(),
  ensureStored?: EnsureStored,
): Promise<number> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return 0; // directory doesn't exist yet
  }
  let deleted = 0;
  for (const name of names) {
    const m = TRACE_FILE_RE.exec(name);
    if (!m) continue;
    const file = path.join(dir, name);
    try {
      const { mtimeMs } = await stat(file);
      if (now - mtimeMs <= TRACE_RETENTION_MS) continue;
      if (ensureStored && !(await ensureStored(m[1]!, () => readFile(file, "utf8")))) continue;
      await unlink(file);
      deleted += 1;
    } catch {
      // May have been deleted concurrently or R2 was unreachable: retry next round
    }
  }
  return deleted;
}

/** With R2 on: uploads the trace if it isn't in R2. */
async function r2EnsureStored(): Promise<EnsureStored> {
  const { db } = await import("./db/client");
  const { runs } = await import("./db/schema");
  const { putTrace, traceExists, traceKey } = await import("./trace-store");
  return async (runId, body) => {
    const [run] = await db
      .select({ repoId: runs.repoId })
      .from(runs)
      .where(inArray(runs.id, [runId]));
    const repoId = run?.repoId ?? null;
    const key = traceKey(repoId, runId);
    if (!(await traceExists(key))) await putTrace(key, await body());
    return true;
  };
}

export function startTraceCleanup(log: FastifyBaseLogger): () => void {
  const tick = async () => {
    const { traceStoreEnabled } = await import("./trace-store");
    const ensure = traceStoreEnabled() ? await r2EnsureStored() : undefined;
    const n = await deleteOldTraces(env.tracesDir, Date.now(), ensure);
    if (n) log.info({ deleted: n }, "Deleted old training traces from disk");
  };
  const run = () =>
    tick().catch((err: unknown) => log.error({ err }, "Training trace cleanup failed"));
  const timer = setInterval(run, INTERVAL_MS);
  timer.unref();
  void run();
  return () => clearInterval(timer);
}
