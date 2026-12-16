/**
 * App map (app_pages): pages the agent saw in tests.
 *
 * - Recording: pages seen by every finished test (passed or found a problem) are merged into the
 *   repository's map: buttons, fields and links are kept as a union (capped).
 * - Same lifecycle as project notes: a page first seen on a PR starts "pending" and is given only to
 *   that PR's tests; "active" when the PR merges, deleted when it closes without merging. So a page
 *   from a PR that never merged doesn't enter the map.
 * - For the agent: active pages and this PR's pending ones, most seen first (at most 40).
 */
import { and, desc, eq, inArray, lt, or, sql } from "drizzle-orm";
import type { MappedPage } from "@detectline/shared";
import { db } from "../db/client";
import { appPages, runs, type AppPage } from "../db/schema";

const MAX_ACTIVE_PAGES = 60;
const PAGES_TO_AGENT = 40;
const CAP = { headings: 5, buttons: 12, fields: 12, links: 12 };

/** Merges two lists: old ones kept, new ones appended, no duplicates, capped. */
export function union(old: string[], fresh: string[], cap: number): string[] {
  const out = [...old];
  for (const v of fresh) if (out.length < cap && !out.includes(v)) out.push(v);
  return out.slice(0, cap);
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Adds the pages the run saw to the repository's map. Does nothing for non-GitHub runs. */
export async function savePages(runId: string, pages: MappedPage[]): Promise<number> {
  if (!pages.length) return 0;
  const [run] = await db
    .select({ repoId: runs.repoId, prNumber: runs.prNumber })
    .from(runs)
    .where(eq(runs.id, runId));
  if (!run?.repoId || !run.prNumber) return 0;
  const { repoId, prNumber } = run;

  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${repoId}::bigint)`);
    const existing = await tx
      .select()
      .from(appPages)
      .where(
        and(
          eq(appPages.repoId, repoId),
          inArray(
            appPages.path,
            pages.map((p) => p.path),
          ),
        ),
      );
    const byPath = new Map(existing.map((e) => [e.path, e]));
    for (const p of pages) {
      const old = byPath.get(p.path);
      if (!old) {
        await tx.insert(appPages).values({
          repoId,
          path: p.path,
          title: p.title,
          headings: p.headings,
          buttons: p.buttons,
          fields: p.fields,
          links: p.links,
          status: "pending",
          prNumber,
          seenInPrs: [prNumber],
          lastRunId: runId,
        });
        continue;
      }
      await tx
        .update(appPages)
        .set({
          title: p.title || old.title,
          headings: union(old.headings, p.headings, CAP.headings),
          buttons: union(old.buttons, p.buttons, CAP.buttons),
          fields: union(old.fields, p.fields, CAP.fields),
          links: union(old.links, p.links, CAP.links),
          seenInPrs: old.seenInPrs.includes(prNumber)
            ? old.seenInPrs
            : [...old.seenInPrs, prNumber].slice(-50),
          lastRunId: runId,
          seenCount: old.seenCount + 1,
          lastSeenAt: new Date(),
        })
        .where(eq(appPages.id, old.id));
    }
  });
  return pages.length;
}

/** Keeps active pages within the cap: the least seen (oldest on ties) are deleted. */
async function trimActive(tx: Tx | typeof db, repoId: number) {
  await tx.execute(sql`
    delete from app_pages where id in (
      select id from (
        select id, row_number() over (order by seen_count desc, last_seen_at desc) as rn
        from app_pages where repo_id = ${repoId} and status = 'active'
      ) x where rn > ${MAX_ACTIVE_PAGES}
    )`);
}

/** PR merged: pending pages seen on it enter the map. */
export async function promotePrPages(repoId: number, prNumber: number): Promise<number> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${repoId}::bigint)`);
    const done = await tx
      .update(appPages)
      .set({ status: "active" })
      .where(
        and(
          eq(appPages.repoId, repoId),
          eq(appPages.status, "pending"),
          sql`${prNumber} = any(${appPages.seenInPrs})`,
        ),
      )
      .returning({ id: appPages.id });
    await trimActive(tx, repoId);
    return done.length;
  });
}

/** PR closed without merging: pending pages not seen on another open PR are deleted. */
export async function dropPrPages(repoId: number, prNumber: number): Promise<number> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${repoId}::bigint)`);
    await tx
      .update(appPages)
      .set({ seenInPrs: sql`array_remove(${appPages.seenInPrs}, ${prNumber}::integer)` })
      .where(
        and(
          eq(appPages.repoId, repoId),
          eq(appPages.status, "pending"),
          sql`${prNumber} = any(${appPages.seenInPrs})`,
        ),
      );
    const gone = await tx
      .delete(appPages)
      .where(
        and(
          eq(appPages.repoId, repoId),
          eq(appPages.status, "pending"),
          sql`cardinality(${appPages.seenInPrs}) = 0`,
        ),
      )
      .returning({ id: appPages.id });
    return gone.length;
  });
}

/** Pending pages older than 30 days from PRs whose close event was missed. */
export async function deleteStalePendingPages(now = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
  const gone = await db
    .delete(appPages)
    .where(and(eq(appPages.status, "pending"), lt(appPages.lastSeenAt, cutoff)))
    .returning({ id: appPages.id });
  return gone.length;
}

/** The map for the agent: active pages and this PR's pending ones. */
export async function getMapForAgent(repoId: number, prNumber?: number): Promise<MappedPage[]> {
  const visible =
    prNumber === undefined
      ? eq(appPages.status, "active")
      : or(
          eq(appPages.status, "active"),
          and(eq(appPages.status, "pending"), sql`${prNumber} = any(${appPages.seenInPrs})`),
        );
  const rows = await db
    .select()
    .from(appPages)
    .where(and(eq(appPages.repoId, repoId), visible))
    .orderBy(desc(appPages.seenCount), desc(appPages.lastSeenAt))
    .limit(PAGES_TO_AGENT);
  return rows.map(toMapped);
}

export function toMapped(r: AppPage): MappedPage {
  return {
    path: r.path,
    title: r.title,
    headings: r.headings,
    buttons: r.buttons,
    fields: r.fields,
    links: r.links,
  };
}

/** All of the repository's pages, for the dashboard. */
export async function listPages(repoId: number): Promise<AppPage[]> {
  return db
    .select()
    .from(appPages)
    .where(eq(appPages.repoId, repoId))
    .orderBy(desc(appPages.seenCount), desc(appPages.lastSeenAt));
}

/** The user removes a page from the map (it's added back if seen again). */
export async function deletePage(repoId: number, id: string): Promise<boolean> {
  const gone = await db
    .delete(appPages)
    .where(and(eq(appPages.id, id), eq(appPages.repoId, repoId)))
    .returning({ id: appPages.id });
  return gone.length > 0;
}
