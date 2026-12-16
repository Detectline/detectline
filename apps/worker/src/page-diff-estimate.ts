/**
 * Estimates the cost impact of page diff mode on the page part from training traces
 * (training/page-diff-estimate.ts). No API key needed; doesn't measure quality (that's what evals are for).
 *
 * Usage:
 *   pnpm --filter @detectline/worker page-diff-estimate --traces <trace dir>
 *
 * Traces: the worker's `--trace-dir` output, `TRAINING_TRACES_DIR` or the api's TRACES_DIR.
 */
import path from "node:path";
import { parseArgs } from "node:util";
import { readTraceDir } from "./training/dataset-io";
import { estimatePageDiff } from "./training/page-diff-estimate";

const { values } = parseArgs({
  args: process.argv.slice(2).filter((a) => a !== "--"),
  options: { traces: { type: "string" } },
  strict: true,
});
if (!values.traces) {
  console.error("Usage: pnpm --filter @detectline/worker page-diff-estimate --traces <dir>");
  process.exit(1);
}

const dir = await readTraceDir(path.resolve(values.traces));
const e = estimatePageDiff(dir.traces);
if (e.decisions === 0) {
  console.log(`[page-diff-estimate] no traces with model decisions in ${dir.files} files.`);
  process.exit(0);
}
const pct = (n: number) => `${((n / e.decisions) * 100).toFixed(0)}%`;
const tokens = (chars: number) => Math.round(chars / 4).toLocaleString("en-US");
const ratio = e.onCost / e.offCost;
console.log(
  `[page-diff-estimate] ${e.runs} runs, ${e.decisions} model decisions` +
    (dir.invalidLines ? ` (skipped ${dir.invalidLines} broken lines)` : ""),
);
console.log(
  `[page-diff-estimate] Pages sent to the model in diff mode: full ${pct(e.fullViews)}, ` +
    `diff ${pct(e.diffViews)}, "unchanged" ${pct(e.unchangedViews)}`,
);
console.log(
  `[page-diff-estimate] Cost of the page part (≈ normal input tokens): today ${tokens(e.offCost)}, ` +
    `in diff mode ${tokens(e.onCost)} → ${(ratio * 100).toFixed(0)}% of today`,
);
console.log(
  "[page-diff-estimate] Note: page part only; cache savings on past tool calls aren't counted. Evals measure quality.",

);
