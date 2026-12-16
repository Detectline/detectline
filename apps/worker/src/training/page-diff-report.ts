/**
 * Decides from traces whether page diff mode (agent/page-diff.ts) should be turned on.
 *
 * Traces are split into two groups by mode (`pageDiffMode` in the trace; without the field: on if a
 * turn sent a diff, otherwise off; before the field was added the mode was never on in prod). With
 * the canary (PAGE_DIFF_SHARE) on in prod, the two groups are randomly split runs of the same period
 * and the same sites.
 *
 * The decision rules are fixed up front (the constants below); the report says which one didn't
 * hold. Eval results (optional) add bug recall and false alarm rate: quality can't be fully measured
 * from traces, so it's never "turn it on" without an eval.
 */
import { costUsd, type RunTrainingTrace, type TrainingRunLabels } from "@detectline/shared";
import { estimatePageDiff, type PageDiffEstimate } from "./page-diff-estimate";

/** At least this many runs per mode for a decision. */
export const MIN_RUNS_PER_MODE = 30;
/** With the mode on, cost per model decision must be at most this share of off (a 20% drop). */
export const MAX_COST_RATIO = 0.8;
/** The error rate may rise at most this much (absolute). */
export const MAX_ERROR_RATE_INCREASE = 0.03;
/** The failed rate may change at most this much (absolute): a drop may mean missed bugs, a rise false alarms. */
export const MAX_FAILED_RATE_SHIFT = 0.1;
/** The not_reproduced rate in reproduction (among stable failed runs) may rise at most this much. */
export const MAX_NOT_REPRODUCED_INCREASE = 0.1;
/** Eval: bug recall may drop at most this much (average over repeats). */
export const MAX_RECALL_DROP = 0.02;
/** Eval: the false alarm rate may rise at most this much. */
export const MAX_FALSE_ALARM_INCREASE = 0;

export interface ModeStats {
  runs: number;
  /** Turns with a model decision (excluding ones replayed from the cache). */
  decisions: number;
  /** Average model cost (USD) of runs with known prices; null if none. */
  avgCostUsd: number | null;
  /** Average cost per model decision: the real measure since runs differ in length. */
  costPerDecisionUsd: number | null;
  avgSteps: number;
  status: Record<string, number>;
  failedRate: number;
  errorRate: number;
  /** Reproduction results (failed runs). */
  repro: Record<string, number>;
  /** The not_reproduced share among reproduced + partial + not_reproduced; null if none. */
  notReproducedRate: number | null;
  /** finish warnings per run (the model tried to finish after testing too little). */
  challengesPerRun: number;
  /** Failed runs in the label file. */
  labels: { confirmed_bug: number; false_alarm: number };
}

export interface EvalSummary {
  pageDiff: boolean;
  recall: number | null;
  falseAlarmRate: number | null;
  avgCostUsd: number;
}

export interface EvalStats {
  files: number;
  recall: number | null;
  falseAlarmRate: number | null;
  avgCostUsd: number;
}

export type Verdict = "open" | "keep_off" | "not_enough_data";

export interface PageDiffReport {
  off: ModeStats;
  on: ModeStats;
  /** An estimate for the page part of runs with the mode off (had it been on). */
  estimate: PageDiffEstimate;
  eval?: { off?: EvalStats; on?: EvalStats };
  verdict: Verdict;
  /** Reasons for the decision (CLI output). */
  reasons: string[];
}

/** The trace's mode: the field if present; otherwise on if a turn sent a diff. */
export function traceMode(trace: RunTrainingTrace): boolean {
  if (trace.pageDiffMode !== undefined) return trace.pageDiffMode;
  return trace.turns.some((t) => t.pageDiff !== undefined);
}

const rate = (n: number, d: number) => (d ? n / d : 0);
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

function modeStats(traces: RunTrainingTrace[], labels: TrainingRunLabels): ModeStats {
  const status: Record<string, number> = {};
  const repro: Record<string, number> = {};
  const lab = { confirmed_bug: 0, false_alarm: 0 };
  let decisions = 0;
  let challenges = 0;
  const costs: number[] = [];
  let pricedDecisions = 0;
  for (const t of traces) {
    status[t.outcome.status] = (status[t.outcome.status] ?? 0) + 1;
    if (t.reproduction) repro[t.reproduction.status] = (repro[t.reproduction.status] ?? 0) + 1;
    const d = t.turns.filter((x) => x.kind !== "step_cache").length;
    decisions += d;
    challenges += t.turns.filter((x) => x.kind === "finish_challenge").length;
    const c = t.usage ? costUsd(t.usage) : null;
    if (c !== null) {
      costs.push(c);
      pricedDecisions += d;
    }
    const l = t.outcome.status === "failed" ? labels[t.runId] : undefined;
    if (l) lab[l] += 1;
  }
  const decided = (repro.reproduced ?? 0) + (repro.partial ?? 0) + (repro.not_reproduced ?? 0);
  const totalCost = costs.reduce((a, b) => a + b, 0);
  return {
    runs: traces.length,
    decisions,
    avgCostUsd: mean(costs),
    costPerDecisionUsd: pricedDecisions ? totalCost / pricedDecisions : null,
    avgSteps: mean(traces.map((t) => t.outcome.stepCount)) ?? 0,
    status,
    failedRate: rate(status.failed ?? 0, traces.length),
    errorRate: rate(status.error ?? 0, traces.length),
    repro,
    notReproducedRate: decided ? (repro.not_reproduced ?? 0) / decided : null,
    challengesPerRun: rate(challenges, traces.length),
    labels: lab,
  };
}

function evalStats(summaries: EvalSummary[]): EvalStats | undefined {
  if (!summaries.length) return undefined;
  const nums = (xs: (number | null)[]) => xs.filter((x): x is number => x !== null);
  return {
    files: summaries.length,
    recall: mean(nums(summaries.map((s) => s.recall))),
    falseAlarmRate: mean(nums(summaries.map((s) => s.falseAlarmRate))),
    avgCostUsd: mean(summaries.map((s) => s.avgCostUsd)) ?? 0,
  };
}

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;

export function pageDiffReport(
  traces: RunTrainingTrace[],
  options: { labels?: TrainingRunLabels; evals?: EvalSummary[] } = {},
): PageDiffReport {
  const labels = options.labels ?? {};
  const offTraces = traces.filter((t) => !traceMode(t));
  const onTraces = traces.filter(traceMode);
  const off = modeStats(offTraces, labels);
  const on = modeStats(onTraces, labels);
  const estimate = estimatePageDiff(offTraces);
  const evalOff = evalStats((options.evals ?? []).filter((e) => !e.pageDiff));
  const evalOn = evalStats((options.evals ?? []).filter((e) => e.pageDiff));

  const reasons: string[] = [];
  const failures: string[] = [];
  const missing: string[] = [];

  if (off.runs < MIN_RUNS_PER_MODE || on.runs < MIN_RUNS_PER_MODE) {
    missing.push(
      `at least ${MIN_RUNS_PER_MODE} runs needed in each mode (off ${off.runs}, on ${on.runs}); enable a canary in prod with PAGE_DIFF_SHARE`,
    );
  } else {
    // Cost: per decision (runs differ in length)
    if (off.costPerDecisionUsd === null || on.costPerDecisionUsd === null) {
      missing.push("no usage with a known price in the traces");
    } else {
      const ratio = on.costPerDecisionUsd / off.costPerDecisionUsd;
      const line = `cost ratio per decision (on / off): ${pct(ratio)}, target at most ${pct(MAX_COST_RATIO)}`;
      (ratio <= MAX_COST_RATIO ? reasons : failures).push(line);
    }
    const errLine = `error rate: off ${pct(off.errorRate)}, on ${pct(on.errorRate)}`;
    (on.errorRate <= off.errorRate + MAX_ERROR_RATE_INCREASE ? reasons : failures).push(errLine);
    const failedLine = `failed rate: off ${pct(off.failedRate)}, on ${pct(on.failedRate)} (at most ±${pct(MAX_FAILED_RATE_SHIFT)} difference)`;
    (Math.abs(on.failedRate - off.failedRate) <= MAX_FAILED_RATE_SHIFT ? reasons : failures).push(
      failedLine,
    );
    if (off.notReproducedRate !== null && on.notReproducedRate !== null) {
      const nrLine = `not_reproduced in reproduction: off ${pct(off.notReproducedRate)}, on ${pct(on.notReproducedRate)}`;
      (on.notReproducedRate <= off.notReproducedRate + MAX_NOT_REPRODUCED_INCREASE
        ? reasons
        : failures
      ).push(nrLine);
    }
  }

  if (!evalOff || !evalOn) {
    missing.push(
      "no eval comparison: eval result files are needed for both modes (--eval, eval --page-diff)",
    );
  } else {
    if (evalOff.recall !== null && evalOn.recall !== null) {
      const line = `eval bugs found: off ${pct(evalOff.recall)}, on ${pct(evalOn.recall)}`;
      (evalOn.recall >= evalOff.recall - MAX_RECALL_DROP ? reasons : failures).push(line);
    }
    if (evalOff.falseAlarmRate !== null && evalOn.falseAlarmRate !== null) {
      const line = `eval false alarms: off ${pct(evalOff.falseAlarmRate)}, on ${pct(evalOn.falseAlarmRate)}`;

      (evalOn.falseAlarmRate <= evalOff.falseAlarmRate + MAX_FALSE_ALARM_INCREASE
        ? reasons
        : failures
      ).push(line);
    }
  }

  // If a rule doesn't hold it stays off even with missing data; if none fails, missing data means wait
  const verdict: Verdict = failures.length
    ? "keep_off"
    : missing.length
      ? "not_enough_data"
      : "open";
  return {
    off,
    on,
    estimate,
    ...(evalOff || evalOn
      ? { eval: { ...(evalOff ? { off: evalOff } : {}), ...(evalOn ? { on: evalOn } : {}) } }
      : {}),
    verdict,
    reasons: [
      ...failures.map((f) => `✖ ${f}`),
      ...missing.map((m) => `… ${m}`),
      ...reasons.map((r) => `✔ ${r}`),
    ],
  };
}
