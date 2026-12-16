/**
 * Pre-labeling with the judge model: reads traces and the last screenshots and writes a suggestion for each
 * run (training/judge.ts). Suggestions show on the review page with review-runs --judge; a human decides.
 * Runs offline and doesn't affect runs. Needs a Claude API key (ANTHROPIC_API_KEY or `ant auth login`);
 * each run is one model call.
 *
 * Usage:
 *   pnpm --filter @detectline/worker judge-runs --traces <trace dir> --out <judge.json>
 *     [--screenshots <dir>]    screenshots (<sha256>.png|jpg|webp or the key's file name)
 *     [--all]                  passed runs too (failed only by default)
 *     [--limit <n>]            at most this many newest runs
 *     [--model <name>]         default claude-opus-5-5
 *
 * If the output file exists, runs labeled with the same prompt version are skipped (resumes where it left off).
 */
import Anthropic from "@anthropic-ai/sdk";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { readTraceDir } from "./training/dataset-io";
import {
  DEFAULT_JUDGE_MODEL,
  JUDGE_PROMPT_VERSION,
  anthropicJudgeCall,
  judgeTrace,
  parseJudgeFile,
  screenshotRefs,
  type JudgeFile,
  type JudgeImage,
} from "./training/judge";

const USAGE =
  "Usage: pnpm --filter @detectline/worker judge-runs --traces <dir> --out <judge.json> " +
  "[--screenshots <dir>] [--all] [--limit <n>] [--model <name>]";

const { values } = parseArgs({
  args: process.argv.slice(2).filter((a) => a !== "--"),
  options: {
    traces: { type: "string" },
    out: { type: "string" },
    screenshots: { type: "string" },
    all: { type: "boolean" },
    limit: { type: "string" },
    model: { type: "string" },
  },
  strict: true,
});
if (!values.traces || !values.out) {
  console.error(USAGE);
  process.exit(1);
}
const limit = values.limit ? Number(values.limit) : Number.POSITIVE_INFINITY;
if (!(limit > 0)) {
  console.error(USAGE);
  process.exit(1);
}
const model = values.model ?? DEFAULT_JUDGE_MODEL;
const out = path.resolve(values.out);

let file: JudgeFile = { version: 1, labels: {} };
try {
  file = parseJudgeFile(JSON.parse(await readFile(out, "utf8"))).file;
} catch {
  // no file: start fresh
}

const MEDIA: Record<string, JudgeImage["mediaType"]> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
};

/** Looks for the screenshot in the local directory: by sha256 name or the key's file name. */
async function loadImage(dir: string, ref: { sha256: string; key?: string }) {
  const names = [
    ...Object.keys(MEDIA).map((ext) => `${ref.sha256}${ext}`),
    ...(ref.key ? [path.basename(ref.key)] : []),
  ];
  for (const name of names) {
    const mediaType = MEDIA[path.extname(name).toLowerCase()];
    if (!mediaType) continue;
    try {
      const data = await readFile(path.join(dir, name));
      return { mediaType, data: data.toString("base64") };
    } catch {
      // not there, next
    }
  }
  return null;
}

const dir = await readTraceDir(path.resolve(values.traces));
const todo = dir.traces
  .filter((t) => values.all || t.outcome.status === "failed")
  .filter((t) => file.labels[t.runId]?.promptVersion !== JUDGE_PROMPT_VERSION)
  .sort((a, b) => b.capturedAt.localeCompare(a.capturedAt))
  .slice(0, limit);

const call = anthropicJudgeCall(new Anthropic(), model);
let done = 0;
let failed = 0;
for (const trace of todo) {
  const images: JudgeImage[] = [];
  if (values.screenshots) {
    for (const ref of screenshotRefs(trace)) {
      const img = await loadImage(path.resolve(values.screenshots), ref);
      if (img) images.push(img);
    }
  }
  try {
    const label = await judgeTrace(trace, call, { model, images });
    if (!label) {
      failed++;
      console.warn(
        `[judge-runs] ${trace.runId}: no valid suggestion (refusal or invalid output)`,
      );
      continue;
    }
    file.labels[trace.runId] = label;
    done++;
    // Written after each suggestion: no work is lost if it's interrupted
    await writeFile(out, `${JSON.stringify(file, null, 2)}\n`);
    console.log(
      `[judge-runs] ${trace.runId}: ${label.verdict}` +
        (label.suggestion ? ` / ${label.suggestion}` : "") +
        ` (${label.confidence})`,
    );
  } catch (err) {
    failed++;
    console.warn(`[judge-runs] ${trace.runId}: model call failed:`, err);
  }
}
console.log(
  `[judge-runs] ${dir.files} trace files, ${todo.length} runs judged: ${done} suggestions, ${failed} failed` +
    (dir.invalidLines ? `, skipped ${dir.invalidLines} broken lines` : ""),

);
console.log(`[judge-runs] Suggestions: ${out} (shown on the page with review-runs --judge)`);
