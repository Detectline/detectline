/**
 * The run process: runs a single test and exits (started by run-process.ts). Code talking to the browser
 * runs here; if the page crashes this process only its own test is affected. Model calls, Redis and api
 * requests are asked of the main process: their keys aren't in this process's environment.
 */
import { writeFileSync } from "node:fs";
import { serialize } from "node:v8";
import type { RunResult, StepResult } from "@detectline/shared";
import type { decide } from "./agent/model";
import { ModelCapacityError } from "./agent/model-gate";
import { runFlow } from "./agent/loop";
import { UsageMeter } from "./agent/usage";
import type { CachedStep } from "./cache/step-cache";
import type { CallMethod, ChildMessage, ParentMessage, StartMessage } from "./run-protocol";
import type { TraceMirrorEvent } from "./training/trace";

// If memory runs out the system should pick this process, not the main worker (page processes even earlier)
try {
  writeFileSync("/proc/self/oom_score_adj", "100");
} catch {
  // Not Linux
}

/** A giant message shouldn't fill the main process's memory. */
const MAX_MESSAGE_BYTES = 48 * 1024 * 1024;

/** If the main process dies the run ends too; Playwright closes the browser on exit. */
process.on("disconnect", () => process.exit(1));
// The main process manages shutdown (shutdown.ts): a signal from the terminal shouldn't cut the running test
process.on("SIGTERM", () => {});
process.on("SIGINT", () => {});

const steps: StepResult[] = [];

function send(message: ChildMessage): Promise<void> {
  const full = { ...message, steps };
  const size = serialize(full).length;
  if (size > MAX_MESSAGE_BYTES) {
    throw new Error(`Run process message too large (${message.type}, ${size} bytes)`
);
  }
  return new Promise((resolve, reject) => {
    process.send!(full, undefined, undefined, (err) => (err ? reject(err) : resolve()));
  });
}

type Reply = Extract<ParentMessage, { type: "reply" }>;
const waiting = new Map<number, (reply: Reply) => void>();
let lastId = 0;

async function call(method: CallMethod, args: unknown[]): Promise<Reply> {
  const id = ++lastId;
  const reply = new Promise<Reply>((resolve) => waiting.set(id, resolve));
  await send({ type: "call", id, method, args });
  return reply;
}

function valueOf<T>(reply: Reply): T {
  if (!reply.error) return reply.value as T;
  if (reply.error.name === "ModelCapacityError") throw new ModelCapacityError();
  throw Object.assign(new Error(reply.error.message), { name: reply.error.name });
}

const remoteDecide: typeof decide = async (system, messages, tools, model, budget) => {
  const reply = await call("decide", [system, messages, tools, model, budget?.remainingMs]);
  budget?.add(reply.waitedMs ?? 0);
  return valueOf(reply);
};

/** The trace copy: an event that couldn't be sent invalidates the copy (a copy out of order isn't used). */
let mirrorBroken = false;
function mirror(event: TraceMirrorEvent): void {
  if (mirrorBroken) return;
  try {
    send({ type: "mirror", event }).catch(() => breakMirror());
  } catch {
    breakMirror();
  }
}
function breakMirror(): void {
  if (mirrorBroken) return;
  mirrorBroken = true;
  send({ type: "mirror", event: { kind: "broken" } }).catch(() => {});
}

async function run(start: StartMessage): Promise<RunResult> {
  return runFlow(
    start.job,
    new UsageMeter(start.model),
    (event) => send({ type: "event", event }),
    {
      steps,
      decideFn: remoteDecide,
      stepCache: start.stepCache
        ? {
            get: async (key) => valueOf<CachedStep[] | null>(await call("cacheGet", [key])),
            save: async (key, saved) => valueOf<void>(await call("cacheSave", [key, saved])),
          }
        : null,
      ...(start.collectTrainingTrace === false
        ? { collectTrainingTrace: false }
        : { traceMirror: mirror }),
      ...(start.access ? { access: start.access } : {}),
      onScreenshot: async (index, png) =>
        valueOf<string | undefined>(await call("screenshot", [index, png])),
      // The trace is kept in the main process and uploaded after the result goes to the PR. An oversized trace is skipped.
      onTrainingTrace: async (trace) => {
        try {
          await send({ type: "trace", trace });
          return `${start.job.runId}.jsonl`;
        } catch (err) {
          console.warn(`[worker] ${start.job.runId}: training trace skipped:`, err);
          return undefined;
        }
      },
      ...(start.videoDir
        ? {
            video: {
              dir: start.videoDir,
              onVideo: (file: string) => send({ type: "video", file }),
              onStart: (file: string) => {
                send({ type: "videoStarted", file }).catch(() => {});
              },
            },
          }
        : {}),
    },
  );
}

process.on("message", (message: ParentMessage) => {
  if (message.type === "reply") {
    waiting.get(message.id)?.(message);
    waiting.delete(message.id);
    return;
  }
  run(message)
    .then((result) => send({ type: "done", result }))
    .catch((err: unknown) =>
      send({
        type: "failed",
        error: {
          name: err instanceof Error ? err.name : "Error",
          message: err instanceof Error ? err.message : String(err),
        },
      }),
    )
    .then(
      () => process.exit(0),
      () => process.exit(1),
    );
});
