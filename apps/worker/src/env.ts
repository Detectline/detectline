import { config } from "dotenv";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Load the .env file at the repository root: apps/worker/src/env.ts -> ../../../.env
config({ path: fileURLToPath(new URL("../../../.env", import.meta.url)) });

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing environment variable: ${name}`);
  return value;
}

// ANTHROPIC_API_KEY is optional: tests run on each team's own key (from the api)
const WORKER_REQUIRED_KEYS = ["REDIS_URL", "API_URL", "INTERNAL_API_TOKEN"] as const;

/**
 * Validates all the given environment variables; lists the missing or whitespace-only ones at once.
 */
export function assertRequiredEnv(names: readonly string[] = WORKER_REQUIRED_KEYS): void {
  const missing = names.filter((name) => !process.env[name]?.trim());
  if (missing.length > 0) {
    throw new Error(`Missing environment variables: ${missing.join(", ")}`
);
  }
}

export const env = {
  // We use getters so the `try.ts` (W1) tool, which needs no queue or api, can run with just
  // ANTHROPIC_API_KEY; `index.ts` and `report.ts` fail right away when they read these fields if a
  // variable is missing.
  get redisUrl(): string {
    return required("REDIS_URL");
  },
  get apiUrl(): string {
    return required("API_URL");
  },
  get internalToken(): string {
    return required("INTERNAL_API_TOKEN");
  },
  get anthropicKey(): string {
    return required("ANTHROPIC_API_KEY");
  },
  model: process.env.ANTHROPIC_MODEL ?? "claude-haiku-5-5",
  // Maximum steps per run. Stops the run if the model loops and repeats the same thing.
  maxSteps: Number(process.env.AGENT_MAX_STEPS || 40),
  // Most a test may spend on the model when the job carries no budget (manual run, CLI); the api
  // sends its own MAX_RUN_COST_USD with every job
  maxRunModelCostUsd: Number(process.env.MAX_RUN_COST_USD || 1),
  // Time waited on the model's rate limit is added to the run's time up to this much; must be shorter
  // than the api's timeout margin (2 min). Waiting before the job starts is separate and doesn't count.
  modelWaitMs: 75_000,
  modelWaitBeforeStartMs: 60_000,
  // A run's total time limit (ms). When exceeded the run ends: "failed" if problems were seen on the site, otherwise "error".
  runTimeoutMs: Number(process.env.RUN_TIMEOUT_MS || 5 * 60 * 1000),
  // A run process exceeding this time is killed (run-process.ts): time limit + rate limit wait + margin
  // for the last step and report. Must be before the api's timeout (time limit + 2 min).
  get runHardLimitMs(): number {
    return this.runTimeoutMs + this.modelWaitMs + 30_000;
  },
  // Time waited on a shutdown signal for running runs to finish (shutdown.ts): the run's time limit +
  // a margin for sending the result, trace and video. Docker's stop_grace_period must be longer than this
  // plus the report time. Not waited in development: Ctrl+C and watch mode stay fast.
  get shutdownDrainMs(): number {
    return process.env.NODE_ENV === "production" ? this.runTimeoutMs + 2 * 60 * 1000 : 0;
  },
  // Time waited to report interrupted runs to the api
  get shutdownReportMs(): number {
    return process.env.NODE_ENV === "production" ? 30_000 : 3_000;
  },
  // Number of runs at once. Each run opens a Chromium (~300-500 MB RAM).
  concurrency: Number(process.env.WORKER_CONCURRENCY || 1),
  headless: process.env.HEADLESS !== "false",
  // Turns off SSRF checks so local development can test targets on localhost or a private network
  // (e.g. a local demo store on :3001). Always ignored in production.
  get allowPrivateTargets(): boolean {
    if (process.env.ALLOW_PRIVATE_TARGETS === "true" && process.env.NODE_ENV === "production") {
      console.warn("[env] ALLOW_PRIVATE_TARGETS=true ignored in production.");
      return false;
    }
    return process.env.ALLOW_PRIVATE_TARGETS === "true";
  },
  // Caches the action steps of passing runs in Redis and replays them in later runs without asking the
  // model. Off by default until intermediate step assertions (assert_text etc.) arrive (turn on with
  // STEP_CACHE_ENABLED=true).
  get stepCacheEnabled(): boolean {
    return process.env.STEP_CACHE_ENABLED === "true";
  },
  // Page diff mode: on the same page, changed lines go instead of the full page (agent/page-diff.ts).
  // It carries a quality risk, so it's off until measured with evals (turn on with PAGE_DIFF_ENABLED=true).
  // Visual comparison: masked screenshots and fingerprints of pages opened for the first time (at most
  // 6) are sent; the api compares them with the previous passing run. VISUAL_SNAPSHOTS=false turns it off
  get visualSnapshotsEnabled(): boolean {
    return process.env.VISUAL_SNAPSHOTS !== "false";
  },
  get pageDiffEnabled(): boolean {
    return process.env.PAGE_DIFF_ENABLED === "true";
  },
  // Ref targeting: same-named and unlabeled controls come with [ref=eN] and a hint in the page view, and
  // tools take refs (browser/aria-refs.ts). It changes the view and tool definitions, so it's off until
  // measured with evals (turn on with ARIA_REFS_ENABLED=true).
  get ariaRefsEnabled(): boolean {
    return process.env.ARIA_REFS_ENABLED === "true";
  },
  // Canary: page diff mode turns on for this share (0–1) of runs; the two groups are compared in prod
  // traces (page-diff-report). 0 or invalid: off. PAGE_DIFF_ENABLED turns it on for all.
  get pageDiffShare(): number {
    const n = Number(process.env.PAGE_DIFF_SHARE ?? 0);
    return Number.isFinite(n) ? Math.min(Math.max(n, 0), 1) : 0;
  },
  // If the preview isn't ready on first open (connection error, 5xx), wait at most this long;
  // 0 turns retrying off (browser/preview-ready.ts)
  get previewReadyTimeoutMs(): number {
    const v = Number(process.env.PREVIEW_READY_TIMEOUT_MS ?? 30_000);
    return Number.isFinite(v) && v >= 0 ? v : 30_000;
  },
  // Weight, request count and LCP/CLS/TBT of visited pages (browser/performance.ts). Not shown to the
  // model; goes to the api with RunResult.performance. Its overhead was measured (at noise level), on by
  // default; PERF_METRICS_ENABLED=false turns it off.
  get perfMetricsEnabled(): boolean {
    return process.env.PERF_METRICS_ENABLED !== "false";
  },
  // Briefly shown messages (browser/live-messages.ts) are always written to the training trace; sending
  // them to the model as a "Messages shown briefly" note changes the view, so it's off until measured
  // with evals (turn on with BRIEF_MESSAGES_ENABLED=true).
  get briefMessagesEnabled(): boolean {
    return process.env.BRIEF_MESSAGES_ENABLED === "true";
  },
  // WCAG 2.x A / AA audit (axe-core, browser/wcag-audit.ts): once per tested page, only serious /
  // critical violations. Not shown to the model and doesn't change the result; goes with
  // RunResult.wcagAudit. AXE_AUDIT_ENABLED=false turns it off.
  get axeAuditEnabled(): boolean {
    return process.env.AXE_AUDIT_ENABLED !== "false";
  },
  // A failed run's problem is retried in a clean browser without asking the model (agent/reproduce.ts);
  // the result goes with RunResult.reproduction and doesn't change the run's result.
  // REPRO_CHECK_ENABLED=false turns it off.
  get reproCheckEnabled(): boolean {
    return process.env.REPRO_CHECK_ENABLED !== "false";
  },
  // A reproduced problem is also looked for on the base branch's address (RunJob.baselineUrl) if the job
  // has one, without asking the model (agent/baseline.ts): did it exist before the PR. Doesn't change the
  // result; goes with RunResult.baseline. BASELINE_COMPARE_ENABLED=false turns it off.
  get baselineCompareEnabled(): boolean {
    return process.env.BASELINE_COMPARE_ENABLED !== "false";
  },
  // When the model says passed=true, the final submit button is double-clicked in a clean browser
  // (agent/double-submit.ts). It creates extra records on the customer's preview, so it's off by
  // default: turn on with DOUBLE_SUBMIT_PROBE_ENABLED=true.
  get doubleSubmitProbeEnabled(): boolean {
    return process.env.DOUBLE_SUBMIT_PROBE_ENABLED === "true";
  },
  stepCacheTtlSeconds: Number(process.env.STEP_CACHE_TTL_SECONDS || 7 * 24 * 60 * 60),
  // Collects masked training traces (ARIA snapshot + tool decisions) and sends them to the api.
  // Off unless TRAINING_TRACE_ENABLED=true.
  get trainingTraceEnabled(): boolean {
    return process.env.TRAINING_TRACE_ENABLED === "true";
  },
  // If set, training traces are also written as `<TRAINING_TRACES_DIR>/<runId>.jsonl`.
  get trainingTracesDir(): string {
    return process.env.TRAINING_TRACES_DIR ? path.resolve(process.env.TRAINING_TRACES_DIR) : "";
  },
  // The run's video (sensitive fields masked). Only videos of runs that found a problem or couldn't
  // finish are uploaded to the api, others are deleted. Turn on with RUN_VIDEO_ENABLED=true.
  get runVideoEnabled(): boolean {
    return process.env.RUN_VIDEO_ENABLED === "true";
  },
  // Temporary directory for videos until they're uploaded (deleted after upload)
  get runVideoDir(): string {
    return path.resolve(process.env.RUN_VIDEO_DIR || path.join(os.tmpdir(), "detectline-videos"));
  },
};
