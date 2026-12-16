/**
 * Coverage map: which pages in a repository are tested how often, which haven't been tested for a
 * long time, and flows the agent suggested that weren't tested separately.
 *
 * Sources: the app map (app_pages), steps of the last 30 days' tests (visits and checks per page),
 * problem memory (open problems) and flow suggestions in project notes.
 */
import { and, desc, eq, gte, ne } from "drizzle-orm";
import { db } from "../db/client";
import { appPages, knownBugs, projectNotes, runs } from "../db/schema";

const WINDOW_DAYS = 30;
const CHECKS = new Set(["check_amount", "assert_text"]);

export interface PageCoverage {
  path: string;
  title: string;
  lastTestedAt: string;
  /** Number of tests that visited this page in the last 30 days */
  tests: number;
  /** Number of checks (amount/text) on this page in the last 30 days */
  checks: number;
  openBugs: number;
  /** Not tested for more than 30 days */
  stale: boolean;
}

export async function coverageOf(repoId: number) {
  const since = new Date(Date.now() - WINDOW_DAYS * 24 * 60 * 60 * 1000);
  const [pages, recent, bugs, flows] = await Promise.all([
    db
      .select()
      .from(appPages)
      .where(and(eq(appPages.repoId, repoId), eq(appPages.status, "active"))),
    db
      .select({ steps: runs.steps })
      .from(runs)
      .where(and(eq(runs.repoId, repoId), gte(runs.createdAt, since)))
      .orderBy(desc(runs.createdAt))
      .limit(300),
    db
      .select({ page: knownBugs.page })
      .from(knownBugs)
      .where(and(eq(knownBugs.repoId, repoId), eq(knownBugs.status, "open"))),
    db
      .select({ id: projectNotes.id, text: projectNotes.text })
      .from(projectNotes)
      .where(
        and(
          eq(projectNotes.repoId, repoId),
          eq(projectNotes.kind, "flow"),
          ne(projectNotes.status, "deleted"),
        ),
      ),
  ]);

  // Per page: how many tests visited, how many checks ran
  const tests = new Map<string, number>();
  const checks = new Map<string, number>();
  for (const r of recent) {
    const seen = new Set<string>();
    for (const st of r.steps ?? []) {
      const page = (st.page ?? "").split("?")[0];
      if (!page) continue;
      seen.add(page);
      if (CHECKS.has(st.action)) checks.set(page, (checks.get(page) ?? 0) + 1);
    }
    for (const p of seen) tests.set(p, (tests.get(p) ?? 0) + 1);
  }
  const openBugs = new Map<string, number>();
  for (const b of bugs) openBugs.set(b.page, (openBugs.get(b.page) ?? 0) + 1);

  const coverage: PageCoverage[] = pages
    .map((p) => ({
      path: p.path,
      title: p.title,
      lastTestedAt: p.lastSeenAt.toISOString(),
      tests: tests.get(p.path) ?? 0,
      checks: checks.get(p.path) ?? 0,
      openBugs: openBugs.get(p.path) ?? 0,
      stale: p.lastSeenAt < since,
    }))
    // Never checked / stale pages first: the ones needing attention on top
    .sort(
      (a, b) => Number(b.stale) - Number(a.stale) || a.checks - b.checks || b.openBugs - a.openBugs,
    );

  return {
    windowDays: WINDOW_DAYS,
    pages: coverage,
    suggestedFlows: flows.map((f) => ({ id: f.id, text: f.text })),
  };
}
