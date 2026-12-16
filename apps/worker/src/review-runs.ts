/**
 * Builds a local review page for labeling beta runs by hand (training/review-page.ts). No API key needed.
 * The page contains (masked) run data from customer sites: it's only opened locally and uploaded nowhere.
 *
 * Usage:
 *   pnpm --filter @detectline/worker review-runs --traces <trace dir> --out <page.html>
 *     [--labels <file>]        the api's automatic labels (training-labels): shown on the card
 *     [--review <file>]        a previous review.json: continue where you left off
 *     [--web-origin <url>]     a dashboard link on each card (e.g. https://detectline.ai)
 *     [--judge <file>]         the judge model's suggestions (judge-runs): shown as suggestions on the card
 *
 * Labels are picked on the page and review.json is saved with "Download"; report: false-alarm-report.
 */
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { readLabels, readTraceDir } from "./training/dataset-io";
import { parseReviewFile, reviewCards } from "./training/false-alarms";
import { judgeOnCards, parseJudgeFile } from "./training/judge";
import { renderReviewPage } from "./training/review-page";

const USAGE =
  "Usage: pnpm --filter @detectline/worker review-runs --traces <dir> --out <page.html> " +
  "[--labels <file>] [--review <file>] [--web-origin <url>] [--judge <file>]";

const { values } = parseArgs({
  args: process.argv.slice(2).filter((a) => a !== "--"),
  options: {
    traces: { type: "string" },
    out: { type: "string" },
    labels: { type: "string" },
    review: { type: "string" },
    "web-origin": { type: "string" },
    judge: { type: "string" },
  },
  strict: true,
});
if (!values.traces || !values.out) {
  console.error(USAGE);
  process.exit(1);
}

const dir = await readTraceDir(path.resolve(values.traces));
const labels = values.labels ? await readLabels(values.labels) : {};
let initial;
if (values.review) {
  const { file, skipped } = parseReviewFile(JSON.parse(await readFile(values.review, "utf8")));
  initial = file;
  if (skipped) console.warn(`[review-runs] skipped ${skipped} invalid entries in the review file`);
}
let cards = reviewCards(dir.traces, labels);
if (values.judge) {
  const { file, skipped } = parseJudgeFile(JSON.parse(await readFile(values.judge, "utf8")));
  if (skipped) console.warn(`[review-runs] skipped ${skipped} invalid entries in the judge file`);
  cards = judgeOnCards(cards, file);
}
const out = path.resolve(values.out);
await writeFile(
  out,
  renderReviewPage(cards, initial, {
    ...(values["web-origin"] ? { webOrigin: values["web-origin"] } : {}),
  }),
);
const reviewed = initial ? cards.filter((c) => initial.reviews[c.runId]).length : 0;
console.log(
  `[review-runs] ${dir.files} trace files, ${cards.length} failed runs` +
    (initial ? ` (${reviewed} already reviewed)` : "") +
    (dir.invalidLines ? `, skipped ${dir.invalidLines} broken lines` : ""),

);
console.log(`[review-runs] Page: ${out} (open in a browser; contains customer data, don't share)`);
