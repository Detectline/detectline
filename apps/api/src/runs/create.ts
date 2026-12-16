/**
 * Creating runs: write it to the database as "queued" and queue the job.
 *
 * Every kind of run (GitHub approval, schedule, API, demo) goes through here.
 * The job id equals the run id (jobId = runId): the same run can't be queued twice.
 */
import { reportLanguageOf } from "../i18n";
import type { ChangedFile, Flow, ModelTier, RunDevice, RunJob } from "@detectline/shared";
import { db } from "../db/client";
import { eq } from "drizzle-orm";
import { repoSettings, runs } from "../db/schema";
import { runQueue } from "../queue";
import { getProjectContext } from "./project-notes";
import { likelyPages } from "./impact";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export interface GithubRunContext {
  installationId: number;
  repoId: number;
  repoFullName: string;
  prNumber: number;
  prTitle?: string;
  prBody?: string;
  headSha: string;
  checkRunId?: number | null;
  /** Files changed in the PR and the total count (the agent focuses the test on them). */
  changedFiles?: ChangedFile[];
  changedFilesTotal?: number;
}

export interface NewRun {
  baseUrl: string;
  flow: Flow;
  userId?: string | null;
  /** The team the run belongs to (its members see it; counts toward the team's limits). */
  teamId?: string | null;
  trigger?: "manual" | "auto" | "comment" | "schedule" | "api" | "demo";
  /** Project of a run without GitHub (scheduled test): settings and notes come from this repository */
  repoId?: number;
  repoFullName?: string;
  scheduledTestId?: string;
  triggeredBy?: string | null;
  /** The approver's numeric GitHub id and (if a team member) Detectline user. */
  triggeredByGithubId?: number | null;
  triggeredByUserId?: string | null;
  github?: GithubRunContext;
  /** The run's device (desktop by default) */
  device?: RunDevice;
  /** The run's model (Haiku by default) */
  model?: ModelTier;
  /** The most that can be spent on the model; the worker's default if not given */
  modelBudgetUsd?: number;
  /** The API key's id, if started with one */
  apiKeyId?: string;
}

/** Database row only. Can be called inside a transaction; doesn't queue. */
export async function insertRun(input: NewRun, tx: Tx | typeof db = db) {
  const g = input.github;
  const [run] = await tx
    .insert(runs)
    .values({
      userId: input.userId ?? null,
      teamId: input.teamId ?? null,
      flowName: input.flow.name,
      instructions: input.flow.instructions,
      baseUrl: input.baseUrl,
      trigger: input.trigger ?? "manual",
      triggeredBy: input.triggeredBy ?? null,
      triggeredByGithubId: input.triggeredByGithubId ?? null,
      triggeredByUserId: input.triggeredByUserId ?? null,
      device: input.device ?? "desktop",
      modelTier: input.model ?? "haiku",
      installationId: g?.installationId ?? null,
      repoId: g?.repoId ?? input.repoId ?? null,
      repoFullName: g?.repoFullName ?? input.repoFullName ?? null,
      scheduledTestId: input.scheduledTestId ?? null,
      apiKeyId: input.apiKeyId ?? null,
      prNumber: g?.prNumber ?? null,
      headSha: g?.headSha ?? null,
      checkRunId: g?.checkRunId ?? null,
      changedFiles: g?.changedFiles?.length
        ? g.changedFiles.slice(0, 300).map((f) => f.path)
        : null,
    })
    .returning();
  return run!;
}

/** Queues the row. Called after insertRun, once the transaction is done. */
/** Whether the repository opted out of training data (Projects page). Counts as opted out if it can't be read. */
export async function trainingOptedOut(repoId: number | null | undefined): Promise<boolean> {
  if (repoId == null) return false;
  const [s] = await db
    .select({ optOut: repoSettings.trainingOptOut })
    .from(repoSettings)
    .where(eq(repoSettings.repoId, repoId));
  return s?.optOut ?? false;
}

/** The repository's browser language, time zone and double-click check (Projects page); empty if unreadable. */
export async function browserSettingsOf(
  repoId: number,
): Promise<{ locale?: string; timezoneId?: string; doubleSubmitProbe?: boolean }> {
  const [s] = await db
    .select({
      locale: repoSettings.browserLocale,
      detected: repoSettings.detectedLocale,
      tz: repoSettings.browserTimezone,
      probe: repoSettings.doubleSubmitProbe,
    })
    .from(repoSettings)
    .where(eq(repoSettings.repoId, repoId));
  return {
    // Without a project setting, the site's own language (<html lang> from earlier tests). Sites in
    // the worker's default language stay on the default, so the prompt doesn't change
    ...(s?.locale
      ? { locale: s.locale }
      : s?.detected && !/^en(-US)?$/i.test(s.detected)
        ? { locale: s.detected }
        : {}),
    ...(s?.tz ? { timezoneId: s.tz } : {}),
    ...(s?.probe ? { doubleSubmitProbe: true } : {}),
  };
}

/** Instruction added for the agent in projects whose report language is Turkish. */
export const TURKISH_SUMMARY_INSTRUCTION =
  "Write the finish summary and every bug description in Turkish. Keep page paths, button labels and quoted page text exactly as they appear on the site.";

/** The repository's standing team instructions (Projects page); empty if unreadable. */
export async function teamInstructionsOf(repoId: number): Promise<string[]> {
  const [s] = await db
    .select({ team: repoSettings.teamInstructions })
    .from(repoSettings)
    .where(eq(repoSettings.repoId, repoId));
  return (s?.team ?? []).filter((t) => typeof t === "string" && t.trim()).slice(0, 10);
}

export async function enqueueRun(runId: string, input: NewRun): Promise<void> {
  const g = input.github;
  // The repository's notes accumulated from earlier tests; if unreadable the test goes on without them
  // (including not-yet-merged notes learned in earlier tests of the same PR)
  const repoId = g?.repoId ?? input.repoId;
  const projectContext = g
    ? await getProjectContext(g.repoId, g.prNumber).catch(() => undefined)
    : repoId !== undefined
      ? await getProjectContext(repoId).catch(() => undefined)
      : undefined;
  // Pages the change most likely affects (past tests and file names)
  const likely = g?.changedFiles?.length
    ? await likelyPages(
        g.repoId,
        g.prNumber,
        g.changedFiles.map((f) => f.path),
      ).catch(() => [])
    : [];
  const optedOut = repoId !== undefined ? await trainingOptedOut(repoId).catch(() => true) : false;
  const team = repoId !== undefined ? await teamInstructionsOf(repoId).catch(() => []) : [];
  const browser = repoId !== undefined ? await browserSettingsOf(repoId).catch(() => ({})) : {};
  // In projects with Turkish reports the agent's summary is Turkish too (it goes into the PR comment).
  // Added to the team instructions, not the system prompt, so recorded eval cassettes don't change
  const reportLang = repoId !== undefined ? await reportLanguageOf(repoId).catch(() => "en") : "en";
  if (reportLang === "tr") team.splice(9, team.length, TURKISH_SUMMARY_INSTRUCTION);
  const job: RunJob = {
    runId,
    baseUrl: input.baseUrl,
    flow: input.flow,
    ...(g && {
      github: {
        installationId: g.installationId,
        repo: g.repoFullName,
        prNumber: g.prNumber,
        prTitle: g.prTitle ?? "",
        prBody: g.prBody ?? "",
        headSha: g.headSha,
        ...(g.changedFiles?.length && {
          changedFiles: g.changedFiles,
          changedFilesTotal: g.changedFilesTotal ?? g.changedFiles.length,
        }),
        ...(likely.length ? { likelyPages: likely } : {}),
      },
    }),
    ...(projectContext && { projectContext }),
    ...(team.length ? { teamInstructions: team } : {}),
    ...browser,
    ...(input.device && input.device !== "desktop" ? { device: input.device } : {}),
    ...(input.model && input.model !== "haiku" ? { model: input.model } : {}),
    ...(input.modelBudgetUsd ? { modelBudgetUsd: input.modelBudgetUsd } : {}),
    ...(optedOut ? { trainingOptOut: true } : {}),
  };
  await runQueue.add("run", job, { jobId: runId });
}

/** insertRun + enqueueRun. */
export async function createRun(input: NewRun) {
  const run = await insertRun(input);
  await enqueueRun(run.id, input);
  return run;
}
