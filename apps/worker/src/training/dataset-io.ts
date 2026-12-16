/**
 * File work for the dataset: reads the trace directory, writes the result.
 *
 * Trace files are `<runId>.jsonl` (each line a RunTrainingTrace): the worker's `--trace-dir` output and the
 * api's TRACES_DIR use this format. Broken lines or ones not matching the schema are skipped and counted;
 * the same runId is taken once.
 */
import { createWriteStream } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { RunTrainingTrace, TrainingRunLabels } from "@detectline/shared";
import type { DatasetExample, DatasetResult } from "./dataset";

export interface TraceDirContents {
  traces: RunTrainingTrace[];
  files: number;
  /** Lines that can't be read as JSON or don't match the trace schema. */
  invalidLines: number;
  /** The second and later copies of the same runId. */
  duplicateRunIds: number;
}

export async function readTraceDir(dir: string): Promise<TraceDirContents> {
  const names = (await readdir(dir)).filter((n) => n.endsWith(".jsonl")).sort();
  const byRunId = new Map<string, RunTrainingTrace>();
  let invalidLines = 0;
  let duplicateRunIds = 0;
  for (const name of names) {
    const raw = await readFile(path.join(dir, name), "utf8");
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      let json: unknown;
      try {
        json = JSON.parse(line);
      } catch {
        invalidLines += 1;
        continue;
      }
      const parsed = RunTrainingTrace.safeParse(json);
      if (!parsed.success) {
        invalidLines += 1;
        continue;
      }
      if (byRunId.has(parsed.data.runId)) {
        duplicateRunIds += 1;
        continue;
      }
      byRunId.set(parsed.data.runId, parsed.data);
    }
  }
  return { traces: [...byRunId.values()], files: names.length, invalidLines, duplicateRunIds };
}

export async function readLabels(file: string): Promise<TrainingRunLabels> {
  const parsed = TrainingRunLabels.safeParse(JSON.parse(await readFile(file, "utf8")));
  if (!parsed.success) {
    throw new Error(
      `Invalid label file (${file}): expected { "<runId>": "confirmed_bug" | "false_alarm" }`
,
    );
  }
  return parsed.data;
}

/** A list file read line by line (empty lines and ones starting with # are skipped). */
export async function readListFile(file: string): Promise<string[]> {
  return (await readFile(file, "utf8"))
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));
}

async function writeJsonl(file: string, examples: DatasetExample[]): Promise<void> {
  const out = createWriteStream(file, { encoding: "utf8" });
  for (const e of examples) {
    if (!out.write(`${JSON.stringify(e)}\n`)) {
      await new Promise<void>((r) => out.once("drain", () => r()));
    }
  }
  await new Promise<void>((resolve, reject) => {
    out.once("error", reject);
    out.end(() => resolve());
  });
}

/** Writes `train.jsonl`, `val.jsonl` and `report.json`. */
export async function writeDataset(
  outDir: string,
  result: DatasetResult,
  extraReport: Record<string, unknown> = {},
): Promise<{ train: string; val: string; report: string }> {
  await mkdir(outDir, { recursive: true });
  const files = {
    train: path.join(outDir, "train.jsonl"),
    val: path.join(outDir, "val.jsonl"),
    report: path.join(outDir, "report.json"),
  };
  await writeJsonl(files.train, result.train);
  await writeJsonl(files.val, result.val);
  await writeFile(
    files.report,
    `${JSON.stringify({ ...extraReport, ...result.report }, null, 2)}\n`,
    "utf8",
  );
  return files;
}
