/**
 * Dashboard data, read from the api with the session cookie (Server Components only).
 */
import { apiGet } from "@/lib/api";
import type {
  Installation,
  CoverageView,
  Overview,
  PreviewAccess,
  ProjectDetail,
  ProjectRepo,
  RunCompare,
  RunDetail,
  RunRow,
  Summary,
  Usage,
} from "@/lib/account-format";

export * from "@/lib/account-format";

/** GitHub installations linked to the account (GitHub page, Overview). */
export async function getInstallations() {
  return (
    (await apiGet<{ installations: Installation[] }>("/me/installations"))?.installations ?? []
  );
}

/** This month's API cost, the monthly limit, key and pause state (Usage, banners). */
export async function getUsage(): Promise<Usage | null> {
  return apiGet<Usage>("/me/usage");
}

/** Test list (Test runs page, the table on Overview). */
export async function getRuns() {
  return (await apiGet<{ runs: RunRow[] }>("/me/runs"))?.runs ?? [];
}

/** Daily API cost for 90 days and the last 30 days' tests (Usage chart and tiles). */
export async function getSummary(): Promise<Summary> {
  return (
    (await apiGet<Summary>("/me/summary")) ?? {
      series: [],
      last30: { runs: 0, failed: 0, passed: 0, spentUsd: 0 },
    }
  );
}

/** Overview page: stat tiles, running tests, latest problems found. */
export async function getOverview(): Promise<Overview> {
  return (
    (await apiGet<Overview>("/me/overview")) ?? {
      stats: {
        runs: 0,
        runsPrev: 0,
        bugs: 0,
        bugPullRequests: 0,
        passRate: null,
        passRatePrev: null,
        avgDurationMs: null,
      },
      active: [],
      issues: [],
    }
  );
}

/** Test detail page: summary, problems, steps. null if missing or someone else's. */
export async function getRunDetail(id: string) {
  return apiGet<RunDetail>(`/me/runs/${encodeURIComponent(id)}`);
}

/** Comparison of two tests (a earlier, b later). */
export async function getRunCompare(a: string, b: string) {
  return apiGet<RunCompare>(
    `/me/runs/compare?a=${encodeURIComponent(a)}&b=${encodeURIComponent(b)}`,
  );
}

/** The user's repos and note counts (Projects page). */
export async function getProjects() {
  return (await apiGet<{ repos: ProjectRepo[] }>("/me/projects"))?.repos ?? [];
}

/** A repo's project notes. null if missing or someone else's. */
export async function getProject(repoId: string) {
  return apiGet<ProjectDetail>(`/me/projects/${encodeURIComponent(repoId)}`);
}

/** The repo's Vercel protection key state and test accounts (no passwords). */
export async function getPreviewAccess(repoId: string) {
  return apiGet<PreviewAccess>(`/me/projects/${encodeURIComponent(repoId)}/access`);
}

/** The repo's coverage map (how often pages are tested, suggested flows). */
export async function getCoverage(repoId: string) {
  return apiGet<CoverageView>(`/me/projects/${encodeURIComponent(repoId)}/coverage`);
}
