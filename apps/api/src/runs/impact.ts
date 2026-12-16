/**
 * History-based impact analysis (without reading code).
 *
 * - Learning: in every finished test the PR's changed files (and folders) are matched with the pages
 *   visited in the test; pages with problems are counted separately (file_page_links).
 * - Prediction: when a new PR is queued its changed files are scored by past links and by how similar
 *   file names are to page names; the 5 most likely pages are given to the agent.
 * On the first PRs only name similarity works; history gains weight as PRs accumulate.
 */
import { and, eq, inArray, or, sql } from "drizzle-orm";
import type { RunJobGitHub, StepResult } from "@detectline/shared";
import { db } from "../db/client";
import { appPages, filePageLinks, runs } from "../db/schema";
import { finalChecks } from "./bug-keys";
import { linkKeys, scoreImpact, suspectFiles, type Suspect } from "./impact-score";

const MAX_FILES = 50;
const MAX_PAGES = 15;

/** Pages visited in the test (the first MAX_PAGES) and pages with problems: the set recordImpact stores. */
function pagesOf(steps: StepResult[]) {
  const visited = [
    ...new Set(steps.map((s) => (s.page ?? "").split("?")[0]).filter(Boolean)),
  ].slice(0, MAX_PAGES) as string[];
  const bugPages = new Set(
    finalChecks(steps)
      .filter((c) => !c.ok)
      .map((c) => c.page),
  );
  return { visited, bugPages };
}

/** Records a finished test's file-page links. */
export async function recordImpact(runId: string, steps: StepResult[]): Promise<number> {
  const [run] = await db
    .select({ repoId: runs.repoId, changedFiles: runs.changedFiles })
    .from(runs)
    .where(eq(runs.id, runId));
  const files = (run?.changedFiles ?? []).slice(0, MAX_FILES);
  if (!run?.repoId || !files.length) return 0;

  const { visited, bugPages } = pagesOf(steps);
  if (!visited.length) return 0;

  const keys = [...new Set(files.flatMap((f) => linkKeys(f).map((k) => k.key)))];
  const values = keys.flatMap((fileKey) =>
    visited.map((page) => ({
      repoId: run.repoId!,
      fileKey,
      page,
      visits: 1,
      bugs: bugPages.has(page) ? 1 : 0,
    })),
  );
  await db
    .insert(filePageLinks)
    .values(values)
    .onConflictDoUpdate({
      target: [filePageLinks.repoId, filePageLinks.fileKey, filePageLinks.page],
      set: {
        visits: sql`${filePageLinks.visits} + 1`,
        bugs: sql`${filePageLinks.bugs} + excluded.bugs`,
        lastSeenAt: sql`now()`,
      },
    });
  return values.length;
}

/** The most likely affected pages for a new PR. Empty list without data. */
export async function likelyPages(
  repoId: number,
  prNumber: number,
  files: string[],
): Promise<NonNullable<RunJobGitHub["likelyPages"]>> {
  const paths = files.slice(0, MAX_FILES);
  if (!paths.length) return [];
  const keys = [...new Set(paths.flatMap((f) => linkKeys(f).map((k) => k.key)))];
  const [links, pages] = await Promise.all([
    db
      .select()
      .from(filePageLinks)
      .where(and(eq(filePageLinks.repoId, repoId), inArray(filePageLinks.fileKey, keys))),
    db
      .select({ path: appPages.path, title: appPages.title })
      .from(appPages)
      .where(
        and(
          eq(appPages.repoId, repoId),
          or(eq(appPages.status, "active"), sql`${prNumber} = any(${appPages.seenInPrs})`),
        ),
      ),
  ]);
  return scoreImpact(paths, pages, links).map((i) => ({ page: i.page, reasons: i.reasons }));
}

/**
 * Suspects among the PR's changed files for problems newly found in this test (impact-score.ts
 * suspectFiles). Key: `${page}|${target}`. History is read with this test's own contribution
 * subtracted: recordImpact runs before the report and writes every changed file as a visit to every
 * visited page and a problem to pages with problems; without subtracting, every file would look suspect.
 */
export async function suspectsOfRun(
  run: { repoId: number | null; changedFiles: string[] | null; steps: StepResult[] | null },
  bugs: { page: string; target: string }[],
): Promise<Map<string, Suspect[]>> {
  const out = new Map<string, Suspect[]>();
  const files = (run.changedFiles ?? []).slice(0, MAX_FILES);
  if (!run.repoId || !files.length || !bugs.length) return out;
  const pages = [...new Set(bugs.map((b) => b.page))];
  const keys = [...new Set(files.flatMap((f) => linkKeys(f).map((k) => k.key)))];
  const [rows, titles] = await Promise.all([
    db
      .select()
      .from(filePageLinks)
      .where(
        and(
          eq(filePageLinks.repoId, run.repoId),
          inArray(filePageLinks.fileKey, keys),
          inArray(filePageLinks.page, pages),
        ),
      ),
    db
      .select({ path: appPages.path, title: appPages.title })
      .from(appPages)
      .where(and(eq(appPages.repoId, run.repoId), inArray(appPages.path, pages))),
  ]);
  const { visited, bugPages } = pagesOf(run.steps ?? []);
  const seen = new Set(visited);
  const links = rows.map((l) => ({
    fileKey: l.fileKey,
    page: l.page,
    visits: Math.max(0, l.visits - (seen.has(l.page) ? 1 : 0)),
    bugs: Math.max(0, l.bugs - (seen.has(l.page) && bugPages.has(l.page) ? 1 : 0)),
  }));
  const titleOf = new Map(titles.map((t) => [t.path, t.title]));
  for (const b of bugs) {
    out.set(
      `${b.page}|${b.target}`,
      suspectFiles(files, { ...b, title: titleOf.get(b.page) }, links),
    );
  }
  return out;
}
