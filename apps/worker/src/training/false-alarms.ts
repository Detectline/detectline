/**
 * False alarm rate on real sites: manual review of beta runs and a report.
 *
 * The eval measures on a single synthetic store; on real sites it isn't known how many of the runs the
 * agent called "failed" were real bugs. The api's automatic labels (training-labels) only cover runs
 * with user feedback or a later fix; the rest are reviewed by hand:
 *
 *   review-runs         produces a local review page from traces (review-page.ts); labels are
 *                       downloaded as review.json
 *   false-alarm-report  traces + review.json (+ automatic labels) → rate, categories, eval candidates
 *
 * A manual label takes precedence over the automatic one; "not sure" counts as neither.
 */
import type {
  BrokenDataKind,
  RunTrainingTrace,
  TrainingRunLabel,
  TrainingRunLabels,
} from "@detectline/shared";

/** False alarm kinds: a shared vocabulary for the report and eval scenarios. */
export const FALSE_ALARM_CATEGORIES = [
  "timing",
  "wrong_expectation",
  "format",
  "dynamic_data",
  "bot_protection",
  "third_party",
  "preview_env",
  "measurement",
  "navigation",
  "other",
] as const;
export type FalseAlarmCategory = (typeof FALSE_ALARM_CATEGORIES)[number];

/** Descriptions shown on the review page and in the report. */
export const CATEGORY_TEXT: Record<FalseAlarmCategory, string> = {
  timing: "Checked before the page had updated",
  wrong_expectation: "The agent inferred the rule or expected value wrong",
  format: "Misread a money, date or number format",
  dynamic_data: "Stock, price or a promotion changed at that moment",
  bot_protection: "Captcha, session or bot protection",
  third_party: "Payment provider sandbox, third-party widget",
  preview_env: "Data or settings were missing in the preview environment",
  measurement: "The visual measurement was wrong (overflow, contrast, hidden control)",
  navigation: "The agent went to the wrong page or step",
  other: "Other",

};

export const REVIEW_VERDICTS = ["real_bug", "false_alarm", "unsure"] as const;
export type ReviewVerdict = (typeof REVIEW_VERDICTS)[number];

export interface RunReview {
  verdict: ReviewVerdict;
  /** Only for false alarms. */
  category?: FalseAlarmCategory;
  note?: string;
  reviewedAt?: string;
}

/** The file the review page downloads. */
export interface ReviewFile {
  version: 1;
  reviews: Record<string, RunReview>;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_NOTE = 2000;

/**
 * Validates the review file. Unknown run ids or decisions are skipped (their count is returned);
 * throws if the file itself is broken.
 */
export function parseReviewFile(json: unknown): { file: ReviewFile; skipped: number } {
  const o = json as { version?: unknown; reviews?: unknown };
  if (!o || o.version !== 1 || typeof o.reviews !== "object" || o.reviews === null) {
    throw new Error("not a review file (expected version: 1 and reviews)");
  }
  const reviews: Record<string, RunReview> = {};
  let skipped = 0;
  for (const [runId, raw] of Object.entries(o.reviews as Record<string, unknown>)) {
    const r = raw as Partial<Record<keyof RunReview, unknown>>;
    const verdict = REVIEW_VERDICTS.find((v) => v === r?.verdict);
    if (!UUID_RE.test(runId) || !verdict) {
      skipped += 1;
      continue;
    }
    const category = FALSE_ALARM_CATEGORIES.find((c) => c === r.category);
    reviews[runId] = {
      verdict,
      ...(verdict === "false_alarm" && category ? { category } : {}),
      ...(typeof r.note === "string" && r.note.trim() ? { note: r.note.slice(0, MAX_NOTE) } : {}),
      ...(typeof r.reviewedAt === "string" ? { reviewedAt: r.reviewedAt } : {}),
    };
  }
  return { file: { version: 1, reviews }, skipped };
}

/** A run card on the review page (from the trace; the trace is already masked). */
export interface ReviewCard {
  runId: string;
  capturedAt: string;
  site: string;
  repo?: string;
  prTitle?: string;
  device?: string;
  flow: string;
  instructions: string;
  summary: string;
  /** Failed steps: tool, input, error text. */
  failedSteps: { step?: number; action: string; input: string; error: string }[];
  reproduction?: string;
  findings: string[];
  autoLabel?: TrainingRunLabel;
  /** The judge model's suggestion (judge-runs); a suggestion only, a human decides. */
  judge?: {
    verdict: string;
    suggestion?: string;
    reason: string;
    promptInjection: boolean;
    blocked: string;
    confidence: string;
    model: string;
  };
  promptVersion: string;
}

interface ControlFindingLike {
  step: number;
  role: string;
  name: string;
  path: string;
  reason: string;
  detail?: string;
}

const MAX_TEXT = 600;
const cut = (s: string, n = MAX_TEXT) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

const hostOf = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

/** PR title: the "Title:" line in the <untrusted_pr_data> block sent to the model. */
function prTitleOf(trace: RunTrainingTrace): string | undefined {
  const block = trace.initialStaticContext.match(
    /<untrusted_pr_data>([\s\S]*?)<\/untrusted_pr_data>/,
  )?.[1];
  return block?.match(/^Title: (.*)$/m)?.[1]?.trim() || undefined;
}

export function reviewCard(trace: RunTrainingTrace, autoLabel?: TrainingRunLabel): ReviewCard {
  const failedSteps = trace.turns
    .filter((t) => t.kind === "model_step" && t.toolResult?.isError && t.decision)
    .map((t) => ({
      ...(t.stepIndex !== undefined ? { step: t.stepIndex } : {}),
      action: t.decision!.name,
      input: cut(JSON.stringify(t.decision!.input), 300),
      error: cut(t.toolResult!.text),
    }));
  const findings = [
    ...(trace.visualFindings ?? []).map((f) => `${f.kind}: ${cut(f.message, 200)} (${f.path})`),
    // Unusable controls (field added in #140; not read if absent from the schema)
    ...((trace as { controlFindings?: ControlFindingLike[] }).controlFindings ?? []).map(
      (f) =>
        `${f.reason}: ${f.role} "${f.name}"${f.detail ? `, ${f.detail}` : ""} (${f.path}, step ${f.step})
`,
    ),
  ];
  findings.push(
    ...(trace.brokenData ?? []).map((f) => `broken data (${f.kind}): "${f.text}" (${f.path})`),
  );
  const r = trace.reproduction;
  const prTitle = prTitleOf(trace);
  return {
    runId: trace.runId,
    capturedAt: trace.capturedAt,
    site: hostOf(trace.baseUrl),
    ...(trace.githubRepo ? { repo: trace.githubRepo } : {}),
    ...(prTitle ? { prTitle: cut(prTitle, 200) } : {}),
    ...(trace.device ? { device: trace.device } : {}),
    flow: trace.flow.name,
    instructions: cut(trace.flow.instructions),
    summary: cut(trace.outcome.summary, 1500),
    failedSteps,
    ...(r ? { reproduction: `${r.status}${r.reason ? ` (${r.reason})` : ""}` } : {}),
    findings,
    ...(autoLabel ? { autoLabel } : {}),
    promptVersion: trace.systemPromptVersion,
  };
}

/** Runs to review: ones that ended failed, newest first. */
export function reviewCards(
  traces: RunTrainingTrace[],
  labels: TrainingRunLabels = {},
): ReviewCard[] {
  return traces
    .filter((t) => t.outcome.status === "failed")
    .sort((a, b) => b.capturedAt.localeCompare(a.capturedAt))
    .map((t) => reviewCard(t, labels[t.runId]));
}

/** The run's final label: manual first; "not sure" counts as unlabeled. */
export function finalLabel(
  runId: string,
  reviews: ReviewFile["reviews"],
  autoLabels: TrainingRunLabels,
): { label: TrainingRunLabel; source: "manual" | "auto" } | null {
  const r = reviews[runId];
  if (r?.verdict === "real_bug") return { label: "confirmed_bug", source: "manual" };
  if (r?.verdict === "false_alarm") return { label: "false_alarm", source: "manual" };
  if (r?.verdict === "unsure") return null;
  const auto = autoLabels[runId];
  return auto ? { label: auto, source: "auto" } : null;
}

/** A 95% Wilson confidence interval for the rate (more reliable than the normal approximation on little data). */
export function wilson(k: number, n: number, z = 1.96): { low: number; high: number } | null {
  if (n === 0) return null;
  const p = k / n;
  const z2 = z * z;
  const center = (p + z2 / (2 * n)) / (1 + z2 / n);
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / (1 + z2 / n);
  return { low: Math.max(0, center - half), high: Math.min(1, center + half) };
}

export interface RateRow {
  key: string;
  falseAlarms: number;
  labeled: number;
}

export interface FalseAlarmReport {
  /** Runs that ended failed. */
  failedRuns: number;
  labeled: number;
  falseAlarms: number;
  realBugs: number;
  unlabeled: number;
  unsure: number;
  /** Label sources. */
  manual: number;
  auto: number;
  rate: number | null;
  interval: { low: number; high: number } | null;
  byCategory: {
    category: FalseAlarmCategory | "uncategorized";
    count: number;
    examples: string[];
  }[];
  byDevice: RateRow[];
  bySite: RateRow[];
  byPromptVersion: RateRow[];
  /** Reproduction result × label: does reproduction help separate false alarms. */
  reproduction: { status: string; falseAlarms: number; realBugs: number }[];
  /**
   * Broken data measurement by result: findings in passed runs are bugs the agent missed or false
   * alarms of the measurement; the decision to show it to customers is made by looking at these.
   */
  brokenData: {
    /** Runs where the measurement ran. */
    measured: number;
    rows: { kind: BrokenDataKind; passed: number; failed: number; examples: string[] }[];
  };
  /** For export-dataset --labels: the final labels. */
  labels: TrainingRunLabels;
}

const MAX_EXAMPLES = 3;

function rateRows(entries: { key: string; fa: boolean }[]): RateRow[] {
  const m = new Map<string, RateRow>();
  for (const e of entries) {
    const row = m.get(e.key) ?? { key: e.key, falseAlarms: 0, labeled: 0 };
    row.labeled += 1;
    if (e.fa) row.falseAlarms += 1;
    m.set(e.key, row);
  }
  return [...m.values()].sort((a, b) => b.labeled - a.labeled || a.key.localeCompare(b.key));
}

function brokenDataSummary(traces: RunTrainingTrace[]): FalseAlarmReport["brokenData"] {
  const measured = traces.filter((t) => t.brokenData);
  const rows = new Map<BrokenDataKind, FalseAlarmReport["brokenData"]["rows"][number]>();
  for (const t of measured) {
    for (const kind of new Set(t.brokenData!.map((f) => f.kind))) {
      const row = rows.get(kind) ?? { kind, passed: 0, failed: 0, examples: [] };
      if (t.outcome.status === "passed") row.passed += 1;
      if (t.outcome.status === "failed") row.failed += 1;
      const first = t.brokenData!.find((f) => f.kind === kind)!;
      if (row.examples.length < MAX_EXAMPLES) {
        row.examples.push(`"${first.text}" (${first.path}, ${t.runId})`);
      }
      rows.set(kind, row);
    }
  }
  return { measured: measured.length, rows: [...rows.values()] };
}

export function falseAlarmReport(
  traces: RunTrainingTrace[],
  review: ReviewFile = { version: 1, reviews: {} },
  autoLabels: TrainingRunLabels = {},
): FalseAlarmReport {
  const failed = traces.filter((t) => t.outcome.status === "failed");
  const labels: TrainingRunLabels = {};
  const rows: { trace: RunTrainingTrace; fa: boolean }[] = [];
  let manual = 0;
  let auto = 0;
  let unsure = 0;
  const categories = new Map<string, string[]>();
  for (const t of failed) {
    if (review.reviews[t.runId]?.verdict === "unsure") unsure += 1;
    const l = finalLabel(t.runId, review.reviews, autoLabels);
    if (!l) continue;
    labels[t.runId] = l.label;
    if (l.source === "manual") manual += 1;
    else auto += 1;
    const fa = l.label === "false_alarm";
    rows.push({ trace: t, fa });
    if (fa) {
      const c = review.reviews[t.runId]?.category ?? "uncategorized";
      categories.set(c, [...(categories.get(c) ?? []), t.runId]);
    }
  }
  const falseAlarms = rows.filter((r) => r.fa).length;
  const repro = new Map<string, { status: string; falseAlarms: number; realBugs: number }>();
  for (const r of rows) {
    const status = r.trace.reproduction?.status ?? "none";
    const row = repro.get(status) ?? { status, falseAlarms: 0, realBugs: 0 };
    if (r.fa) row.falseAlarms += 1;
    else row.realBugs += 1;
    repro.set(status, row);
  }
  return {
    brokenData: brokenDataSummary(traces),
    failedRuns: failed.length,
    labeled: rows.length,
    falseAlarms,
    realBugs: rows.length - falseAlarms,
    unlabeled: failed.length - rows.length,
    unsure,
    manual,
    auto,
    rate: rows.length ? falseAlarms / rows.length : null,
    interval: wilson(falseAlarms, rows.length),
    byCategory: [...categories.entries()]
      .map(([category, ids]) => ({
        category: category as FalseAlarmCategory | "uncategorized",
        count: ids.length,
        examples: ids.slice(0, MAX_EXAMPLES),
      }))
      .sort((a, b) => b.count - a.count || a.category.localeCompare(b.category)),
    byDevice: rateRows(rows.map((r) => ({ key: r.trace.device ?? "desktop", fa: r.fa }))),
    bySite: rateRows(
      rows.map((r) => ({ key: r.trace.githubRepo ?? hostOf(r.trace.baseUrl), fa: r.fa })),
    ),
    byPromptVersion: rateRows(rows.map((r) => ({ key: r.trace.systemPromptVersion, fa: r.fa }))),
    reproduction: [...repro.values()].sort((a, b) => a.status.localeCompare(b.status)),
    labels,
  };
}
