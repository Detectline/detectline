/** Messages between the main worker and the run process (run-child.ts). */
import type { RunJob, RunResult, RunTrainingTrace, StepResult } from "@detectline/shared";
import type { RunAccess } from "./access";
import type { TraceMirrorEvent } from "./training/trace";

export interface StartMessage {
  type: "start";
  job: RunJob;
  model: string;
  access?: RunAccess;
  stepCache: boolean;
  videoDir?: string;
  collectTrainingTrace?: boolean;
}

/** Work the main process does on behalf of the run process: the API key, Redis and api access live there. */
export type CallMethod = "decide" | "cacheGet" | "cacheSave" | "screenshot";

export type ParentMessage =
  | StartMessage
  | { type: "reply"; id: number; value?: unknown; waitedMs?: number; error?: RemoteError };

export interface RemoteError {
  name: string;
  message: string;
}

export type ChildMessage = {
  /** The steps so far: written to the report if the process crashes. */
  steps?: StepResult[];
} & (
  | { type: "call"; id: number; method: CallMethod; args: unknown[] }
  | { type: "event"; event: unknown }
  | { type: "trace"; trace: RunTrainingTrace }
  /** The trace's raw copy (training/trace-copy.ts): the trace is completed from it if the process crashes. */
  | { type: "mirror"; event: TraceMirrorEvent }
  | { type: "video"; file: string }
  /** Video recording started: the partial file is found from here if the process crashes. */
  | { type: "videoStarted"; file: string }
  | { type: "done"; result: RunResult }
  | { type: "failed"; error: RemoteError }
);

/** Passed to the browser processes too: a crashed run's browser is found and closed with it. */
export const RUN_MARK = "DETECTLINE_RUN_MARK";
