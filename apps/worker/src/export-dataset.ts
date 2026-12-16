/**
 * Builds an SFT dataset from training traces (training/dataset.ts). Needs no API key, Redis or api; doesn't
 * train, only writes files.
 *
 * Usage:
 *   pnpm --filter @detectline/worker export-dataset --traces <trace dir> --out <output dir>
 *   [--labels <file>]            { "<runId>": "confirmed_bug" | "false_alarm" }; failed runs are only
 *                                included if confirmed_bug
 *   [--prompt-version <version>] repeatable; all if not given
 *   [--tool-version <version>]   repeatable
 *   [--model <model>]            repeatable
 *   [--exclude-repos <file>]     one owner/name per line
 *   [--max-per-flow <n>]         at most this many runs per repo + flow (default 20)
 *   [--val-ratio <0-1>]          share of repos set aside for validation (default 0.1)
 *   [--keep-hosts]               site addresses and repo names aren't replaced with placeholders
 *
 * Output: <out>/train.jsonl, <out>/val.jsonl, <out>/report.json
 */
import path from "node:path";
import { parseArgs } from "node:util";
import { buildDataset, DEFAULT_MAX_PER_FLOW, DEFAULT_VAL_RATIO } from "./training/dataset";
import { readLabels, readListFile, readTraceDir, writeDataset } from "./training/dataset-io";

const USAGE =
  "Usage: pnpm --filter @detectline/worker export-dataset --traces <dir> --out <dir> " +
  "[--labels <file>] [--prompt-version <v>] [--tool-version <v>] [--model <m>] " +
  "[--exclude-repos <file>] [--max-per-flow <n>] [--val-ratio <0-1>] [--keep-hosts]";

function fail(message: string): never {
  console.error(`[export-dataset] ${message}`);
  process.exit(1);
}

let values;
try {
  ({ values } = parseArgs({
    args: process.argv.slice(2).filter((arg) => arg !== "--"),
    options: {
      traces: { type: "string" },
      out: { type: "string" },
      labels: { type: "string" },
      "prompt-version": { type: "string", multiple: true },
      "tool-version": { type: "string", multiple: true },
      model: { type: "string", multiple: true },
      "exclude-repos": { type: "string" },
      "max-per-flow": { type: "string" },
      "val-ratio": { type: "string" },
      "keep-hosts": { type: "boolean" },
    },
    strict: true,
  }));
} catch (err) {
  fail(`${err instanceof Error ? err.message : String(err)}\n${USAGE}`);
}

if (!values.traces || !values.out) fail(USAGE);
const tracesDir = path.resolve(values.traces);
const outDir = path.resolve(values.out);
// Trace files are .jsonl too: if the output goes to the same directory it would be taken as traces next time
if (tracesDir === outDir) fail("--out can't be the same directory as --traces.");

const maxPerFlow = Number(values["max-per-flow"] ?? DEFAULT_MAX_PER_FLOW);
if (!Number.isInteger(maxPerFlow) || maxPerFlow < 1)
  fail("--max-per-flow must be a positive integer.");
const valRatio = Number(values["val-ratio"] ?? DEFAULT_VAL_RATIO);
if (!(valRatio >= 0 && valRatio < 1)) fail("--val-ratio must be between 0 and 1 (1 excluded).");

const dir = await readTraceDir(tracesDir).catch((err) =>
  fail(`Couldn't read the trace directory (${tracesDir}): ${err instanceof Error ? err.message : String(err)}`),
);
const labels = values.labels
  ? await readLabels(values.labels).catch((err) => fail(String(err?.message ?? err)))
  : undefined;
const excludeRepos = values["exclude-repos"]
  ? await readListFile(values["exclude-repos"]).catch((err) => fail(String(err?.message ?? err)))
  : undefined;

const result = buildDataset(dir.traces, {
  ...(labels ? { labels } : {}),
  ...(values["prompt-version"] ? { promptVersions: values["prompt-version"] } : {}),
  ...(values["tool-version"] ? { toolVersions: values["tool-version"] } : {}),
  ...(values.model ? { models: values.model } : {}),
  ...(excludeRepos ? { excludeRepos } : {}),
  maxPerFlow,
  valRatio,
  normalizeHosts: !values["keep-hosts"],
});
const files = await writeDataset(outDir, result, {
  createdAt: new Date().toISOString(),
  files: dir.files,
  invalidLines: dir.invalidLines,
  duplicateRunIds: dir.duplicateRunIds,
});

const r = result.report;
const SKIP_LABELS: Record<string, string> = {
  status_error: "error",
  status_cancelled: "cancelled",
  failed_unlabeled: "failed (unlabeled)",
  false_alarm: "false alarm",
  no_finish: "no finish (time/step limit)",
  missing_prompt: "old trace without a prompt",
  prompt_version: "prompt version",
  tool_version: "tool version",
  model: "model",
  excluded_repo: "excluded repo",
  duplicate: "duplicate",
  over_flow_cap: "flow cap",
  privacy: "privacy",
  no_targets: "no targets",
};
const skipped = Object.entries(r.skipped)
  .map(([k, n]) => `${SKIP_LABELS[k] ?? k} ${n}`)
  .join(", ");
console.log(
  `[export-dataset] ${dir.files} files, ${r.runsIn} traces read` +
    (dir.invalidLines ? `, skipped ${dir.invalidLines} broken lines` : "") +
    (dir.duplicateRunIds ? `, skipped ${dir.duplicateRunIds} duplicate runIds` : ""),
);
console.log(
  `[export-dataset] ${r.runsUsed} runs used${skipped ? `; filtered out: ${skipped}` : ""}`,
);
console.log(
  `[export-dataset] train ${r.train} examples (${r.trainRepos} repos), val ${r.val} examples (${r.valRepos} repos)`,

);
for (const [version, n] of Object.entries(r.byPromptVersion)) {
  console.log(`[export-dataset]   prompt ${version.slice(0, 12)}: ${n} examples`);
}
if (r.runsUsed > 0 && r.valRepos === 0 && valRatio > 0) {
  console.log("[export-dataset] Warning: the validation set is empty (too few repos).");
}
console.log(`[export-dataset] Written: ${files.train}, ${files.val}, ${files.report}`);
