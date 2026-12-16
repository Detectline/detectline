/**
 * Run videos (VIDEOS_DIR/<runId>.webm) are kept for at most 14 days. Videos may contain personal data
 * shown as plain text on the page (names, addresses), so the period is short. Old files are deleted
 * hourly and the run's video field cleared (the dashboard hides the player).
 */
import { readdir, stat, unlink } from "node:fs/promises";
import path from "node:path";
import type { FastifyBaseLogger } from "fastify";
import { inArray } from "drizzle-orm";
import { db } from "./db/client";
import { runs } from "./db/schema";
import { env } from "./env";

export const VIDEO_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;
const INTERVAL_MS = 60 * 60 * 1000;
const VIDEO_FILE_RE = /^([0-9a-f-]{36})\.webm$/i;

/** Deletes expired videos; returns the run ids of the deleted videos. */
export async function deleteOldVideoFiles(
  dir = env.videosDir,
  now = Date.now(),
): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return []; // directory doesn't exist yet
  }
  const deleted: string[] = [];
  for (const name of names) {
    const m = VIDEO_FILE_RE.exec(name);
    if (!m) continue;
    const file = path.join(dir, name);
    try {
      const { mtimeMs } = await stat(file);
      if (now - mtimeMs > VIDEO_RETENTION_MS) {
        await unlink(file);
        deleted.push(m[1]!);
      }
    } catch {
      // May have been deleted concurrently
    }
  }
  return deleted;
}

export function startVideoCleanup(log: FastifyBaseLogger): () => void {
  const tick = async () => {
    const ids = await deleteOldVideoFiles();
    if (!ids.length) return;
    await db.update(runs).set({ videoKey: null }).where(inArray(runs.id, ids));
    log.info({ deleted: ids.length }, "Deleted old run videos");
  };
  const run = () => tick().catch((err: unknown) => log.error({ err }, "Video cleanup failed"));
  const timer = setInterval(run, INTERVAL_MS);
  timer.unref();
  void run();
  return () => clearInterval(timer);
}
