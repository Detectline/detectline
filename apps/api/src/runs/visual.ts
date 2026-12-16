/**
 * Visual comparison: the fingerprint of pages first opened in a run is compared with the same page
 * of the same repository on the same device in the previous passing run (excluding the same PR's own
 * runs, so the change's effect shows). Noticeably changed pages are written to the run; the dashboard
 * shows them with before / after screenshots and the PR comment with one line. Doesn't change the result.
 *
 * Screenshots of passing runs become the baseline for later runs; the last 5 per repository, device
 * and page are kept.
 */
import { and, desc, eq, isNull, ne, or, sql } from "drizzle-orm";
import {
  VISUAL_CHANGE_MIN,
  visualDiff,
  type PageSnapshot,
  type VisualChange,
} from "@detectline/shared";
import { db } from "../db/client";
import { pageSnapshots, runs } from "../db/schema";

const KEEP_PER_PAGE = 5;

export async function compareAndStoreSnapshots(
  run: { id: string; repoId: number | null; device: string; prNumber: number | null },
  status: string,
  snapshots: PageSnapshot[],
): Promise<VisualChange[]> {
  if (!run.repoId || !snapshots.length) return [];
  const changes: VisualChange[] = [];
  for (const s of snapshots) {
    const [base] = await db
      .select()
      .from(pageSnapshots)
      .where(
        and(
          eq(pageSnapshots.repoId, run.repoId),
          eq(pageSnapshots.device, run.device),
          eq(pageSnapshots.path, s.path),
          ne(pageSnapshots.runId, run.id),
          run.prNumber === null
            ? undefined
            : or(isNull(pageSnapshots.prNumber), ne(pageSnapshots.prNumber, run.prNumber)),
        ),
      )
      .orderBy(desc(pageSnapshots.createdAt))
      .limit(1);
    if (!base) continue;
    const diff = visualDiff(base.fingerprint, s.fingerprint);
    if (diff !== null && diff >= VISUAL_CHANGE_MIN) {
      changes.push({
        path: s.path,
        changed: Math.round(diff * 100) / 100,
        key: s.key,
        baselineRunId: base.runId,
        baselineKey: base.screenshotKey,
        baselineAt: base.createdAt.toISOString(),
      });
    }
  }
  if (changes.length) {
    changes.sort((a, b) => b.changed - a.changed);
    await db.update(runs).set({ visualChanges: changes }).where(eq(runs.id, run.id));
  }
  if (status === "passed") {
    await db.insert(pageSnapshots).values(
      snapshots.map((s) => ({
        repoId: run.repoId!,
        device: run.device,
        path: s.path,
        runId: run.id,
        prNumber: run.prNumber,
        screenshotKey: s.key,
        fingerprint: s.fingerprint,
      })),
    );
    // The last 5 per page
    await db.execute(sql`
      delete from ${pageSnapshots} p
      where p.repo_id = ${run.repoId} and p.device = ${run.device}
        and p.path in (${sql.join(
          snapshots.map((s) => sql`${s.path}`),
          sql`, `,
        )})
        and p.id not in (
          select id from ${pageSnapshots} q
          where q.repo_id = p.repo_id and q.device = p.device and q.path = p.path
          order by q.created_at desc limit ${KEEP_PER_PAGE}
        )`);
  }
  return changes;
}
