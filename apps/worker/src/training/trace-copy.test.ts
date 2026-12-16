/**
 * The trace's copy in the main process: produces the same trace as the run process's own (masking
 * included); an incomplete or oversized copy isn't used.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, it } from "node:test";
import type { StepResult, TrainingTraceTurn } from "@detectline/shared";
import { SecretScrubber } from "../privacy/scrub";
import { TraceCopy } from "./trace-copy";
import { TrainingTraceCollector, type TraceMirrorEvent } from "./trace";

const PASSWORD = "Hunter-2-Secret";
const OTP = "839201";

const meta = () => ({
  runId: randomUUID(),
  model: "claude-haiku-5-5",
  systemPromptVersion: "sha256:a",
  toolSchemaVersion: "sha256:b",
  baseUrl: "https://shop.example.net/",
  flow: { name: "Checkout", instructions: "Pay with the test card. Contact ada@example.com" },
  initialStaticContext: "Flow: Checkout",
  projectContextIncluded: false,
});

const turn = (
  page: string,
  input: Record<string, unknown>,
): Omit<TrainingTraceTurn, "turnIndex"> => ({
  kind: "model_step",
  startedAt: "2026-11-26T10:00:00.000Z",
  durationMs: 5,
  pageSnapshot: page,
  decision: { name: "fill", input },
  toolResult: { text: `Filled ${String(input.value)}`, isError: false },
});

const steps = (): StepResult[] => [
  {
    index: 0,
    action: "fill",
    input: { name: "Code", value: OTP },
    detail: `Typed ${OTP}`,
    ok: true,
  },
];

/** A run like in the run process: events also go to the copy at the same time. */
function run(copy: TraceCopy) {
  const mirror = (e: TraceMirrorEvent) => copy.apply(structuredClone(e));
  const scrubber = new SecretScrubber(mirror);
  scrubber.registerSecret(PASSWORD, "password");
  const collector = new TrainingTraceCollector(meta(), mirror);
  // The code is on the page in the first turn but recorded only in the second (the mask must be retroactive)
  collector.recordTurn(turn(`- text "Your code is ${OTP}"`, { name: "Email", value: "x" }));
  scrubber.registerSensitiveFill("One-time code", OTP);
  collector.recordTurn(turn(`- textbox "Password" ${PASSWORD}`, { name: "Code", value: OTP }));
  return { scrubber, collector };
}

const outcome = () => ({ status: "error" as const, summary: "Stopped", steps: steps() });
const withoutTime = <T extends { capturedAt: string }>(t: T) => ({ ...t, capturedAt: "" });

describe("TraceCopy", () => {
  it("produces the same trace as the run process; a value learned later is masked too", () => {
    const copy = new TraceCopy();
    const { scrubber, collector } = run(copy);
    const own = collector.finalize(scrubber, outcome());
    const fromCopy = copy.build(outcome())!;
    assert.deepEqual(withoutTime(fromCopy), withoutTime(own));
    const text = JSON.stringify(fromCopy);
    for (const secret of [PASSWORD, OTP, "ada@example.com"]) {
      assert.equal(text.includes(secret), false, secret);
    }
    assert.equal(fromCopy.outcome.hadSensitiveInputs, true);
  });

  it("masks the steps in place too", () => {
    const copy = new TraceCopy();
    run(copy);
    const s = steps();
    copy.build({ ...outcome(), steps: s });
    assert.equal(JSON.stringify(s).includes(OTP), false);
  });

  it("the crash label is written to the trace's result", () => {
    const copy = new TraceCopy();
    run(copy);
    const crash = { kind: "heap_oom" as const, exitCode: 134, afterSteps: 1 };
    assert.deepEqual(copy.build({ ...outcome(), crash })!.outcome.crash, crash);
  });

  it("a new collector replaces the previous one", () => {
    const copy = new TraceCopy();
    run(copy);
    const second = meta();
    copy.apply({ kind: "meta", meta: second });
    const trace = copy.build(outcome())!;
    assert.equal(trace.runId, second.runId);
    assert.equal(trace.turns.length, 0);
  });

  it("an incomplete or oversized copy isn't used", () => {
    const broken = new TraceCopy();
    run(broken);
    broken.apply({ kind: "broken" });
    assert.equal(broken.build(outcome()), undefined);

    const big = new TraceCopy(10_000);
    run(big);
    big.apply({ kind: "turn", turn: turn("x".repeat(20_000), { name: "A", value: "b" }) });
    assert.equal(big.build(outcome()), undefined);

    assert.equal(new TraceCopy().build(outcome()), undefined, "no trace without a collector");
  });
});
