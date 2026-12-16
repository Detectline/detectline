/**
 * Each test runs in its own process (run-child.ts). The tested page can fill that process's memory
 * through Playwright or crash it (e.g. dev console messages); the main worker and other tests running
 * at the same time aren't affected. A crashed test becomes `error` right away.
 */
import { type ChildProcess, execFile, fork } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  RunCrash,
  RunCrashKind,
  RunJob,
  RunResult,
  RunTrainingTrace,
  StepResult,
} from "@detectline/shared";
import type { RunAccess } from "./access";
import { decide } from "./agent/model";
import { ModelCapacityError, WaitBudget } from "./agent/model-gate";
import type { UsageMeter } from "./agent/usage";
import { repairVideo } from "./browser/video-repair";
import type { StepCache } from "./cache/step-cache";
import { scrubSensitiveText } from "./privacy/scrub";
import { type ChildMessage, type ParentMessage, RUN_MARK, type StartMessage } from "./run-protocol";
import { TraceCopy } from "./training/trace-copy";

/** The run process's memory limit: an ordinary test uses about 200 MB. */
const CHILD_HEAP_MB = 768;
/** A process that said it's done is killed if it doesn't exit within this time. */
const EXIT_WAIT_MS = 5_000;
/** At most this long is waited for a crashed process's processes (so the video file closes). */
const TREE_WAIT_MS = 3_000;
/** The tail of the run process's error output kept for the crash reason. */
const STDERR_TAIL_CHARS = 8_192;
/** The main worker's secrets: the process opening foreign sites doesn't see them. */
const PARENT_ONLY = ["ANTHROPIC_API_KEY", "INTERNAL_API_TOKEN", "REDIS_URL", "NODE_OPTIONS"];

/** Messages the customer sees (PR comment). */
export const CRASHED_SUMMARY =
  "The test stopped unexpectedly, most likely because the page used too much memory or flooded the browser with messages.";
export const OVERDUE_SUMMARY =
  "The test stopped responding and was ended, most likely because the page kept the browser too busy.";

export interface RunProcessOptions {
  job: RunJob;
  meter: UsageMeter;
  /** Updated while the run is in progress: if the process crashes the steps so far go to the report. */
  steps: StepResult[];
  access?: RunAccess;
  stepCache?: StepCache | null;
  videoDir?: string;
  collectTrainingTrace?: boolean;
  onEvent: (event: unknown) => Promise<void>;
  onScreenshot: (stepIndex: number, png: Buffer) => Promise<string | undefined>;
  onTrainingTrace: (trace: RunTrainingTrace) => void;
  onVideo: (file: string) => void;
  /** A process running longer than this is killed; must be shorter than the api's timeout. */
  hardLimitMs: number;
  /** For tests: a function standing in for the model, and the memory limit. */
  decideFn?: typeof decide;
  /** The team's Anthropic key for this test (from the api); stays in this process */
  apiKey?: string;
  heapMb?: number;
}

interface Running {
  child: ChildProcess;
  mark: string;
  tmpDir: string;
}
const running = new Set<Running>();

/** Processes carrying the run's environment: the run process, the browser and page processes (Linux). */
export function markedPids(mark: string): number[] {
  if (process.platform !== "linux") return [];
  const needle = `${RUN_MARK}=${mark}`;
  return readdirSync("/proc")
    .filter((name) => /^\d+$/.test(name))
    .map(Number)
    .filter((pid) => {
      if (pid === process.pid) return false;
      try {
        return readFileSync(`/proc/${pid}/environ`, "latin1").split("\0").includes(needle);
      } catch {
        return false;
      }
    });
}

/** Is it the ffmpeg process writing Playwright's video (Linux)? */
function isVideoEncoder(pid: number): boolean {
  try {
    return /ffmpeg/.test(readFileSync(`/proc/${pid}/comm`, "latin1"));
  } catch {
    return false;
  }
}

/**
 * Kills the run process and the processes it opened; the returned promise resolves once taskkill
 * finishes on Windows. `spareVideo`: ffmpeg isn't killed; when its input ends it closes the video itself.
 */
function killTree(run: Running, spareVideo = false): Promise<void> {
  const { child } = run;
  let done = Promise.resolve();
  if (child.exitCode === null && child.signalCode === null) {
    if (process.platform === "win32" && child.pid) {
      // Closes the browser too; must be asked before the process dies
      done = new Promise((resolve) => {
        execFile("taskkill", ["/pid", String(child.pid), "/T", "/F"], () => resolve());
      });
    } else {
      child.kill("SIGKILL");
    }
  }
  for (const pid of markedPids(run.mark)) {
    if (spareVideo && isVideoEncoder(pid)) continue;
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Exited in the meantime
    }
  }
  return done;
}

/**
 * Kills processes and waits for them to exit (Linux). ffmpeg is killed last: it gets a short time to
 * finish the video first, so the last frames in memory are written to the file too.
 */
async function killTreeAndWait(run: Running): Promise<void> {
  await killTree(run, true);
  const until = Date.now() + TREE_WAIT_MS;
  while (markedPids(run.mark).length > 0 && Date.now() < until) {
    await new Promise((r) => setTimeout(r, 50));
  }
  await killTree(run);
}

/** Crash kind: timeout, JavaScript memory, killed from outside, or another exit. */
export function crashKind(exit: {
  overdue: boolean;
  code: number | null;
  signal: NodeJS.Signals | null;
  stderr: string;
}): RunCrashKind {
  if (exit.overdue) return "overdue";
  if (/heap out of memory|Allocation failed/i.test(exit.stderr)) return "heap_oom";
  if (exit.signal === "SIGKILL") return "killed";
  return "exit";
}

// If the worker shuts down with runs in progress (shutdown.ts), no browsers or temp files are left behind
process.on("exit", () => {
  for (const run of running) {
    void killTree(run);
    try {
      rmSync(run.tmpDir, { recursive: true, force: true });
    } catch {
      // The container is shutting down anyway
    }
  }
});

/** Runs the test in a separate process. The test's error or the process crash is thrown. */
export async function runInProcess(options: RunProcessOptions): Promise<RunResult> {
  const { job, meter, steps } = options;
  // The browser's temp files live here too: deleted together on a crash
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "detectline-run-"));
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    [RUN_MARK]: path.basename(tmpDir),
    TMPDIR: tmpDir,
    TMP: tmpDir,
    TEMP: tmpDir,
  };
  const startedAt = Date.now();
  // Emptied rather than deleted: in development it shouldn't be reloaded from .env (dotenv doesn't override existing values)
  for (const name of PARENT_ONLY) childEnv[name] = "";

  const child = fork(fileURLToPath(new URL("./run-child.ts", import.meta.url)), {
    env: childEnv,
    execArgv: [
      "--import",
      import.meta.resolve("tsx"),
      `--max-old-space-size=${options.heapMb ?? CHILD_HEAP_MB}`,
    ],
    serialization: "advanced",
    stdio: ["ignore", "inherit", "pipe", "ipc"],
  });
  const run: Running = { child, mark: path.basename(tmpDir), tmpDir };
  running.add(run);

  // Error output goes to the worker's log as is; its tail is kept for the crash reason
  let stderrTail = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    process.stderr.write(chunk);
    stderrTail = (stderrTail + chunk.toString("utf8")).slice(-STDERR_TAIL_CHARS);
  });

  let exitCode: number | null = null;
  let exitSignal: NodeJS.Signals | null = null;
  const exited = new Promise<void>((resolve) => {
    child.once("exit", (code, signal) => {
      exitCode = code;
      exitSignal = signal;
      if (code !== 0) {
        console.warn(`[worker] ${job.runId}: run process exited (${signal ?? code})`);
      }
      resolve();
    });
    child.once("error", () => resolve());
  });

  const reply = (message: ParentMessage) => {
    if (child.connected) child.send(message, () => {});
  };

  // For the trace and partial video on a crash: the trace copy and the video's path
  const traceCopy = options.collectTrainingTrace === false ? undefined : new TraceCopy();
  let videoStarted: string | undefined;
  let videoHanded = false;
  let settled = false;
  let crashed = false;

  let events = Promise.resolve();
  let overdue = false;
  const timer = setTimeout(() => {
    overdue = true;
    console.warn(`[worker] ${job.runId}: killing a run process past its time`);
    // ffmpeg isn't killed: when its input ends it finishes the video, then killTreeAndWait kills it
    void killTree(run, true);
  }, options.hardLimitMs);

  try {
    const outcome = new Promise<RunResult>((resolve, reject) => {
      child.on("message", (raw) => {
        const message = raw as ChildMessage;
        if (message.steps) steps.splice(0, steps.length, ...message.steps);
        switch (message.type) {
          case "call":
            void answer(message, options, meter).then(reply);
            break;
          case "event":
            events = events.then(() => options.onEvent(message.event)).catch(() => {});
            break;
          case "trace":
            options.onTrainingTrace(message.trace);
            break;
          case "mirror":
            traceCopy?.apply(message.event);
            break;
          case "videoStarted":
            videoStarted = message.file;
            break;
          case "video":
            videoHanded = true;
            options.onVideo(message.file);
            break;
          case "done":
            settled = true;
            resolve(message.result);
            break;
          case "failed":
            settled = true;
            reject(Object.assign(new Error(message.error.message), { name: message.error.name }));
            break;
        }
      });
      // The last queued messages ("done") may be processed after exit; "close" comes after all of them
      child.once("close", () => {
        if (settled) return;
        crashed = true;
        reject(new Error(overdue ? OVERDUE_SUMMARY : CRASHED_SUMMARY));
      });
      child.once("error", reject);
    });
    const start: StartMessage = {
      type: "start",
      job,
      model: meter.model,
      ...(options.access ? { access: options.access } : {}),
      stepCache: !!options.stepCache,
      ...(options.videoDir ? { videoDir: options.videoDir } : {}),
      ...(options.collectTrainingTrace === false ? { collectTrainingTrace: false } : {}),
    };
    reply(start);
    const result = await outcome;
    await events;
    return result;
  } finally {
    clearTimeout(timer);
    let exitTimer: NodeJS.Timeout | undefined;
    await Promise.race([
      exited,
      new Promise((resolve) => {
        exitTimer = setTimeout(resolve, EXIT_WAIT_MS);
      }),
    ]);
    clearTimeout(exitTimer);
    await killTreeAndWait(run);
    if (crashed) {
      await keepCrashEvidence({
        options,
        crash: {
          kind: crashKind({ overdue, code: exitCode, signal: exitSignal, stderr: stderrTail }),
          ...(exitCode !== null ? { exitCode } : {}),
          ...(exitSignal ? { signal: exitSignal } : {}),
          afterSteps: steps.length,
        },
        summary: overdue ? OVERDUE_SUMMARY : CRASHED_SUMMARY,
        durationMs: Date.now() - startedAt,
        stderrTail,
        traceCopy,
        video: videoHanded ? undefined : videoStarted,
      });
    }
    running.delete(run);
    await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(
      () => {},
    );
  }
}

/**
 * Evidence of a crashed run: where and why it stopped (log and last step), the training trace
 * completed from the copy in the main process, and the partial video. Fail-open: none affect the result.
 */
async function keepCrashEvidence(params: {
  options: RunProcessOptions;
  crash: RunCrash;
  summary: string;
  durationMs: number;
  stderrTail: string;
  traceCopy: TraceCopy | undefined;
  video: string | undefined;
}): Promise<void> {
  const { options, crash, summary } = params;
  const { job, meter, steps } = options;
  const exit = crash.signal ?? crash.exitCode ?? "?";
  const lastLines = scrubSensitiveText(params.stderrTail.trim().split("\n").slice(-5).join(" | "));
  console.warn(
    `[worker] ${job.runId}: run process crashed: ${crash.kind} (${exit}), after ${crash.afterSteps} steps` +
      (lastLines ? `; last output: ${lastLines.slice(-1_000)}` : ""),

  );
  // So the dashboard shows where the test stopped (errors inside the run end the same way)
  steps.push({
    index: steps.length,
    action: "error",
    detail: summary,
    ok: false,
    startedAt: new Date().toISOString(),
    durationMs: 0,
  });
  try {
    const trace = params.traceCopy?.build({
      status: "error",
      summary,
      durationMs: params.durationMs,
      steps,
      usage: meter.snapshot(),
      crash,
    });
    if (trace) options.onTrainingTrace(trace);
  } catch (err) {
    console.warn(`[worker] ${job.runId}: couldn't hand over the crashed run's trace:`, err);
  }
  if (params.video) {
    try {
      const file = await repairVideo(params.video);
      if (file) options.onVideo(file);
    } catch (err) {
      console.warn(`[worker] ${job.runId}: couldn't hand over the crashed run's video:`, err);
    }
  }
}

/** Makes the run process's request; errors come back as a response too. */
async function answer(
  message: Extract<ChildMessage, { type: "call" }>,
  options: RunProcessOptions,
  meter: UsageMeter,
): Promise<ParentMessage> {
  const { id, args } = message;
  let budget: WaitBudget | undefined;
  try {
    let value: unknown;
    switch (message.method) {
      case "decide": {
        const [system, messages, tools, model] = args as Parameters<typeof decide>;
        const waitMs = args[4] as number | undefined;
        budget = new WaitBudget(Date.now(), waitMs ?? 0);
        const response = await (options.decideFn ?? decide)(
          system,
          messages,
          tools,
          model,
          budget,
          options.apiKey,
        );
        meter.add(response.usage);
        value = JSON.parse(JSON.stringify(response));
        break;
      }
      case "cacheGet":
        value = (await options.stepCache?.get(args[0] as string)) ?? null;
        break;
      case "cacheSave":
        await options.stepCache?.save(...(args as Parameters<StepCache["save"]>));
        break;
      case "screenshot":
        // The structured clone may bring a Buffer back as a Uint8Array
        value = await options.onScreenshot(args[0] as number, Buffer.from(args[1] as Uint8Array));
        break;
    }
    return { type: "reply", id, value, waitedMs: budget?.waitedMs ?? 0 };
  } catch (err) {
    return {
      type: "reply",
      id,
      waitedMs: budget?.waitedMs ?? 0,
      error: {
        name: err instanceof ModelCapacityError ? "ModelCapacityError" : "Error",
        message: err instanceof Error ? err.message : String(err),
      },
    };
  }
}
