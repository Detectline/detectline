/**
 * The page diff mode decision: canary selection, the trace's mode and the decision rules (with known values).
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { RunTrainingTrace } from "@detectline/shared";
import { choosePageDiffMode } from "../agent/page-diff";
import { MIN_RUNS_PER_MODE, pageDiffReport, traceMode, type EvalSummary } from "./page-diff-report";

let id = 0;
/** A fake trace: 10 model decisions; cost at claude-haiku-5-5 prices (input $0.1 / million tokens). */
function trace(o: {
  mode?: boolean;
  diffTurn?: boolean;
  status?: "passed" | "failed" | "error";
  inputTokens?: number;
  repro?: "reproduced" | "not_reproduced";
  challenges?: number;
}): RunTrainingTrace {
  id += 1;
  const turns = Array.from({ length: 10 }, (_, i) => ({
    kind: "model_step",
    pageSnapshot: `URL: https://a/${i}`,
    ...(o.diffTurn && i === 1 ? { pageDiff: "Page unchanged since your last view." } : {}),
  }));
  for (let i = 0; i < (o.challenges ?? 0); i++) {
    turns.push({ kind: "finish_challenge", pageSnapshot: "URL: https://a/x" });
  }
  return {
    runId: `00000000-0000-4000-8000-${String(id).padStart(12, "0")}`,
    ...(o.mode !== undefined ? { pageDiffMode: o.mode } : {}),
    turns,
    outcome: { status: o.status ?? "passed", summary: "", stepCount: 10 },
    usage: {
      model: "claude-haiku-5-5",
      modelCalls: 10,
      inputTokens: o.inputTokens ?? 1_000_000,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    },
    ...(o.repro
      ? {
          reproduction: {
            status: o.repro,
            checks: [],
            pageProblems: { original: 0, seenAgain: 0 },
            replayedSteps: 1,
            durationMs: 1,
          },
        }
      : {}),
  } as unknown as RunTrainingTrace;
}

/** n runs: every 5th run failed (reproduced). */
const group = (n: number, o: Parameters<typeof trace>[0]) =>
  Array.from({ length: n }, (_, i) =>
    trace(i % 5 === 0 ? { ...o, status: "failed", repro: "reproduced" } : o),
  );

const evals = (offRecall: number, onRecall: number, offFa = 0, onFa = 0): EvalSummary[] => [
  { pageDiff: false, recall: offRecall, falseAlarmRate: offFa, avgCostUsd: 0.005 },
  { pageDiff: true, recall: onRecall, falseAlarmRate: onFa, avgCostUsd: 0.004 },
];

const N = MIN_RUNS_PER_MODE;

describe("choosePageDiffMode", () => {
  it("PAGE_DIFF_ENABLED turns it on for all; off if the share is 0 or invalid", () => {
    assert.equal(
      choosePageDiffMode(true, 0, () => 0.99),
      true,
    );
    assert.equal(
      choosePageDiffMode(false, 0, () => 0),
      false,
    );
    assert.equal(
      choosePageDiffMode(false, Number.NaN, () => 0),
      false,
    );
  });

  it("canary: on with probability equal to the share", () => {
    assert.equal(
      choosePageDiffMode(false, 0.2, () => 0.1),
      true,
    );
    assert.equal(
      choosePageDiffMode(false, 0.2, () => 0.5),
      false,
    );
    assert.equal(
      choosePageDiffMode(false, 5, () => 0.99),
      true,
      "a share above 1 counts as 1",
    );
  });
});

describe("traceMode", () => {
  it("the field in the trace wins; otherwise on if a turn sent a diff", () => {
    assert.equal(traceMode(trace({ mode: true })), true, "on even if no diff was sent");
    assert.equal(traceMode(trace({ mode: false })), false);
    assert.equal(traceMode(trace({ diffTurn: true })), true);
    assert.equal(traceMode(trace({})), false, "an old trace without the field is off");
  });
});

describe("pageDiffReport", () => {
  it("if every rule holds: turn it on", () => {
    const traces = [
      ...group(N, { mode: false }),
      ...group(N, { mode: true, inputTokens: 700_000 }),
    ];
    const r = pageDiffReport(traces, { evals: evals(0.9, 0.9) });
    assert.equal(r.verdict, "open", r.reasons.join("\n"));
    assert.equal(r.off.runs, N);
    assert.equal(r.on.runs, N);
    assert.ok(Math.abs(r.off.costPerDecisionUsd! - 0.01) < 1e-9);
    assert.ok(Math.abs(r.on.costPerDecisionUsd! - 0.007) < 1e-9);
    assert.equal(r.off.repro.reproduced, N / 5);
    assert.equal(r.off.notReproducedRate, 0);
  });

  it("if cost doesn't drop enough: keep it off", () => {
    const traces = [
      ...group(N, { mode: false }),
      ...group(N, { mode: true, inputTokens: 900_000 }),
    ];
    const r = pageDiffReport(traces, { evals: evals(0.9, 0.9) });
    assert.equal(r.verdict, "keep_off");
    assert.match(
      r.reasons[0]!,
      /^✖ cost ratio per decision \(on \/ off\): 90\.0%, target at most 80\.0%/,
    );
  });

  it("if the error rate rises or the eval misses bugs: keep it off", () => {
    const errors = [
      ...group(N, { mode: false }),
      ...group(N - 5, { mode: true, inputTokens: 700_000 }),
      ...Array.from({ length: 5 }, () => trace({ mode: true, status: "error" })),
    ];
    assert.equal(pageDiffReport(errors, { evals: evals(0.9, 0.9) }).verdict, "keep_off");

    const cheap = [...group(N, { mode: false }), ...group(N, { mode: true, inputTokens: 700_000 })];
    const missed = pageDiffReport(cheap, { evals: evals(0.9, 0.8) });
    assert.equal(missed.verdict, "keep_off");
    assert.ok(missed.reasons.some((l) => l.startsWith("✖ eval bugs found")));
    const alarms = pageDiffReport(cheap, { evals: evals(0.9, 0.9, 0, 0.1) });
    assert.equal(alarms.verdict, "keep_off");
  });

  it("few runs in the canary or no eval: no decision", () => {
    const few = [...group(N, { mode: false }), ...group(5, { mode: true, inputTokens: 700_000 })];
    const r = pageDiffReport(few, { evals: evals(0.9, 0.9) });
    assert.equal(r.verdict, "not_enough_data");
    assert.ok(r.reasons.some((l) => l.includes("PAGE_DIFF_SHARE")));

    const cheap = [...group(N, { mode: false }), ...group(N, { mode: true, inputTokens: 700_000 })];
    const noEval = pageDiffReport(cheap);
    assert.equal(noEval.verdict, "not_enough_data", "no turn-on without an eval");
    assert.ok(noEval.reasons.some((l) => l.includes("no eval comparison")
));
  });

  it("labels, finish warnings and reproduction are counted separately per group", () => {
    const off = trace({ mode: false, status: "failed", repro: "not_reproduced", challenges: 2 });
    const on = trace({ mode: true, status: "failed", repro: "reproduced" });
    const r = pageDiffReport([off, on], {
      labels: { [off.runId]: "false_alarm", [on.runId]: "confirmed_bug" },
    });
    assert.deepEqual(r.off.labels, { confirmed_bug: 0, false_alarm: 1 });
    assert.deepEqual(r.on.labels, { confirmed_bug: 1, false_alarm: 0 });
    assert.equal(r.off.challengesPerRun, 2);
    assert.equal(r.off.notReproducedRate, 1);
    assert.equal(r.on.notReproducedRate, 0);
    assert.equal(r.off.decisions, 12, "a finish warning is a model decision too");
  });
});
