/**
 * The decision to turn on page diff mode: splits traces by mode and compares them, recommending by rules
 * written in advance (training/page-diff-report.ts, docs/ARCHITECTURE.md). No API key needed.
 *
 * Usage:
 *   pnpm --filter @detectline/worker page-diff-report --traces <trace dir>
 *     [--labels <file>]           { "<runId>": "confirmed_bug" | "false_alarm" }
 *     [--eval <file>] ...         eval result files (evals/results/*.json; for both modes)
 *
 * Traces: the worker's `--trace-dir` output, `TRAINING_TRACES_DIR` or the api's TRACES_DIR.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { readLabels, readTraceDir } from "./training/dataset-io";
import { pageDiffReport, type EvalSummary, type ModeStats } from "./training/page-diff-report";

const USAGE =
  "Usage: pnpm --filter @detectline/worker page-diff-report --traces <dir> " +
  "[--labels <file>] [--eval <file>]...";

const { values } = parseArgs({
  args: process.argv.slice(2).filter((a) => a !== "--"),
  options: {
    traces: { type: "string" },
    labels: { type: "string" },
    eval: { type: "string", multiple: true },
  },
  strict: true,
});
if (!values.traces) {
  console.error(USAGE);
  process.exit(1);
}

const dir = await readTraceDir(path.resolve(values.traces));
const labels = values.labels ? await readLabels(values.labels) : undefined;
const evals: EvalSummary[] = [];
for (const file of values.eval ?? []) {
  const json = JSON.parse(await readFile(file, "utf8")) as { summary?: EvalSummary };
  if (!json.summary || typeof json.summary.pageDiff !== "boolean") {
    console.error(`[page-diff-report] ${file} isn't an eval result file (no summary.pageDiff)`);
    process.exit(1);
  }
  evals.push(json.summary);
}

const r = pageDiffReport(dir.traces, { ...(labels ? { labels } : {}), evals });
const pct = (x: number | null) => (x === null ? "-" : `${(x * 100).toFixed(1)}%`);
const usd = (x: number | null) => (x === null ? "-" : `$${x.toFixed(5)}`);
const counts = (o: Record<string, number>) =>
  Object.entries(o)
    .map(([k, v]) => `${k} ${v}`)
    .join(", ") || "-";
const row = (name: string, s: ModeStats) =>
  [
    `${name}: ${s.runs} runs, ${s.decisions} model decisions`,
    `  cost: ${usd(s.avgCostUsd)} per run, ${usd(s.costPerDecisionUsd)} per decision`,
    `  average steps ${s.avgSteps.toFixed(1)}; results: ${counts(s.status)}`,
    `  reproduction: ${counts(s.repro)} (not_reproduced ${pct(s.notReproducedRate)})`,
    `  finish warnings per run ${s.challengesPerRun.toFixed(2)}; labels: confirmed bug ${s.labels.confirmed_bug}, false alarm ${s.labels.false_alarm}`,
  ].join("\n");

console.log(
  `[page-diff-report] ${dir.files} files` +
    (dir.invalidLines ? `, skipped ${dir.invalidLines} broken lines` : "") +
    (dir.duplicateRunIds ? `, skipped ${dir.duplicateRunIds} duplicate runs` : ""),
);
console.log(row("Off", r.off));
console.log(row("On ", r.on));
if (r.estimate.decisions) {
  console.log(
    `Estimate (if the off runs had been on, page part only): cost ratio ${(
      (r.estimate.onCost / r.estimate.offCost) *
      100
    ).toFixed(0)}%`,
  );
}
for (const [name, e] of [
  ["off", r.eval?.off],
  ["on", r.eval?.on],
] as const) {
  if (e) {
    console.log(
      `Eval (${name}, ${e.files} files): bugs found ${pct(e.recall)}, false alarms ${pct(e.falseAlarmRate)}, $${e.avgCostUsd.toFixed(4)} per run`,
    );
  }
}
const VERDICT = {
  open: "TURN ON: every rule holds (PAGE_DIFF_ENABLED=true)",
  keep_off: "KEEP OFF: at least one rule doesn't hold",
  not_enough_data: "NO DECISION: not enough data",

} as const;
console.log(`\nRecommendation: ${VERDICT[r.verdict]}`);
for (const line of r.reasons) console.log(`  ${line}`);
