/**
 * The training trace's copy in the main process. The run process (run-child.ts) also sends the trace's
 * start info, every turn and the values to mask here. If the process crashes the trace is completed from
 * here with the same `finalize` and the same mask list the run process would use.
 *
 * The data arrives raw and is kept in memory only; `build` gives nothing out without masking.
 * Fail-open: an error doesn't affect the run, only no trace comes out.
 */
import type { RunTrainingTrace } from "@detectline/shared";
import { SecretScrubber } from "../privacy/scrub";
import {
  TrainingTraceCollector,
  type TraceMirrorEvent,
  type TrainingTraceOutcomeInput,
} from "./trace";

/** The copy's memory limit (approximate, JSON length): the copy is dropped if exceeded. */
export const TRACE_COPY_MAX_CHARS = 64 * 1024 * 1024;

export class TraceCopy {
  private collector: TrainingTraceCollector | undefined;
  private readonly scrubber = new SecretScrubber();
  private chars = 0;
  private broken = false;

  constructor(private readonly maxChars = TRACE_COPY_MAX_CHARS) {}

  /** Applies an event from the run process. */
  apply(event: TraceMirrorEvent): void {
    if (this.broken) return;
    try {
      switch (event.kind) {
        case "secret":
          this.scrubber.registerSecret(event.value, event.tag);
          return;
        case "sensitive":
          this.scrubber.hadSensitiveInputs = true;
          return;
        case "broken":
          this.drop();
          return;
        case "meta":
          // A new collector replaces the previous one (as in the run process)
          this.chars = this.size(event.meta);
          this.collector = new TrainingTraceCollector(event.meta);
          break;
        case "turn":
          this.chars += this.size(event.turn);
          this.collector?.recordTurn(event.turn);
          break;
      }
      if (this.chars > this.maxChars) this.drop();
    } catch {
      this.drop();
    }
  }

  /** Produces the masked trace (masks the steps in place too); undefined if there's no copy or it's incomplete. */
  build(outcome: TrainingTraceOutcomeInput): RunTrainingTrace | undefined {
    if (this.broken || !this.collector) return undefined;
    try {
      return this.collector.finalize(this.scrubber, outcome);
    } catch (err) {
      console.warn("[worker] couldn't complete the crashed run's trace:", err);
      return undefined;
    }
  }

  private drop(): void {
    this.broken = true;
    this.collector = undefined;
  }

  private size(value: unknown): number {
    return JSON.stringify(value)?.length ?? 0;
  }
}
