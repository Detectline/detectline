/**
 * The false alarm rate on real sites (training/false-alarms.ts). No API key needed.
 *
 * Usage:
 *   pnpm --filter @detectline/worker false-alarm-report --traces <trace dir>
 *     [--review <review.json>]   manual labels downloaded from the review page
 *     [--labels <file>]          the api's automatic labels (manual labels take precedence)
 *     [--out <file>]             writes the final labels in export-dataset --labels format
 */
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { readLabels, readTraceDir } from "./training/dataset-io";
import {
  CATEGORY_TEXT,
  falseAlarmReport,
  parseReviewFile,
  type RateRow,
  type ReviewFile,
} from "./training/false-alarms";

const USAGE =
  "Usage: pnpm --filter @detectline/worker false-alarm-report --traces <dir> " +
  "[--review <review.json>] [--labels <file>] [--out <label file>]";

const { values } = parseArgs({
  args: process.argv.slice(2).filter((a) => a !== "--"),
  options: {
    traces: { type: "string" },
    review: { type: "string" },
    labels: { type: "string" },
    out: { type: "string" },
  },
  strict: true,
});
if (!values.traces) {
  console.error(USAGE);
  process.exit(1);
}

const dir = await readTraceDir(path.resolve(values.traces));
const auto = values.labels ? await readLabels(values.labels) : {};
let review: ReviewFile | undefined;
if (values.review) {
  const parsed = parseReviewFile(JSON.parse(await readFile(values.review, "utf8")));
  review = parsed.file;
  if (parsed.skipped)
    console.warn(`[false-alarm-report] skipped ${parsed.skipped} invalid entries in the review file`);
}
const r = falseAlarmReport(dir.traces, review, auto);

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
const rows = (title: string, list: RateRow[]) => {
  if (!list.length) return;
  console.log(`\n${title}`);
  for (const row of list) {
    console.log(
      `  ${row.key}: ${row.falseAlarms}/${row.labeled} false alarms (${pct(row.falseAlarms / row.labeled)})`,
    );
  }
};

console.log(
  `[false-alarm-report] ${dir.files} trace files, ${r.failedRuns} failed runs; ${r.labeled} labeled ` +
    `(${r.manual} manual, ${r.auto} automatic), ${r.unlabeled} unlabeled (${r.unsure} "not sure")`,
);
if (r.rate === null || !r.interval) {
  console.log(
    "\nNo labeled runs yet: build a review page with review-runs and label it first.",
  );
} else {
  console.log(
    `\nFalse alarm rate: ${pct(r.rate)} (${r.falseAlarms}/${r.labeled}), 95% interval ${pct(r.interval.low)}–${pct(r.interval.high)}`,
  );
  console.log(`Real bugs: ${r.realBugs}`);
}
if (r.byCategory.length) {
  console.log("\nFalse alarm categories (eval scenario candidates, most frequent first):");
  for (const c of r.byCategory) {
    const text = c.category === "uncategorized" ? "no category selected" : CATEGORY_TEXT[c.category];
    console.log(`  ${c.count} × ${c.category}: ${text}`);
    console.log(`      examples: ${c.examples.join(", ")}`);
  }
}
rows("By device:", r.byDevice);
rows("By site:", r.bySite);
rows("By prompt version:", r.byPromptVersion);
if (r.reproduction.length) {
  console.log(
    "\nReproduction × label (if false alarms cluster in not_reproduced, reproduction is a good filter):",
  );
  for (const x of r.reproduction) {
    console.log(`  ${x.status}: ${x.falseAlarms} false alarms, ${x.realBugs} real bugs`);
  }
}
if (r.brokenData.rows.length) {
  console.log(`\nBroken data measurement (in ${r.brokenData.measured} runs; the model doesn't see it):`);
  for (const x of r.brokenData.rows) {
    console.log(`  ${x.kind}: in ${x.passed} passed, ${x.failed} failed runs`);
    for (const e of x.examples) console.log(`      ${e}`);
  }
}
if (values.out) {
  await writeFile(values.out, JSON.stringify(r.labels, null, 2));
  console.log(
    `\n[false-alarm-report] wrote ${Object.keys(r.labels).length} labels: ${values.out} (export-dataset --labels)`
,
  );
}
