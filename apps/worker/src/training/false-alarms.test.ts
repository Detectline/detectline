/**
 * False alarm review: cards, label priority, rate and confidence interval, categories.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { RunTrainingTrace } from "@detectline/shared";
import {
  falseAlarmReport,
  finalLabel,
  parseReviewFile,
  reviewCards,
  wilson,
  type ReviewFile,
} from "./false-alarms";

let n = 0;
const uuid = () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;

function fakeTrace(o: {
  status?: "passed" | "failed";
  repo?: string;
  device?: string;
  repro?: "reproduced" | "not_reproduced";
  summary?: string;
  capturedAt?: string;
}): RunTrainingTrace {
  return {
    schemaVersion: 1,
    runId: uuid(),
    capturedAt: o.capturedAt ?? "2026-11-23T10:00:00.000Z",
    model: "claude-haiku-5-5",
    systemPromptVersion: "sha256:prompt-a",
    toolSchemaVersion: "sha256:tools",
    baseUrl: "https://shop-git-feat.vercel.app/cart",
    flow: { name: "cart", instructions: "Add a shirt and check the total." },
    initialStaticContext:
      "<untrusted_pr_data>\nRepository: acme/shop (PR #3)\nTitle: Compact cart\nDescription:\n</untrusted_pr_data>",
    projectContextIncluded: false,
    ...(o.repo ? { githubRepo: o.repo } : {}),
    ...(o.device ? { device: o.device } : {}),
    turns: [
      {
        turnIndex: 0,
        stepIndex: 0,
        kind: "model_step",
        startedAt: "2026-11-23T10:00:00.000Z",
        durationMs: 10,
        pageSnapshot: "URL: https://shop/cart",
        decision: { name: "assert_text", input: { text: "Total: $59.90" } },
        toolResult: { text: 'Expected text not found: "Total: $59.90"', isError: true },
      },
      {
        turnIndex: 1,
        stepIndex: 1,
        kind: "finish",
        startedAt: "2026-11-23T10:00:01.000Z",
        durationMs: 10,
        pageSnapshot: "URL: https://shop/cart",
        decision: { name: "finish", input: { passed: false } },
      },
    ],
    outcome: {
      status: o.status ?? "failed",
      summary: o.summary ?? "The total is wrong.",
      stepCount: 2,
      hadSensitiveInputs: false,
      redactionCount: 0,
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
  } as RunTrainingTrace;
}

const review = (reviews: ReviewFile["reviews"]): ReviewFile => ({ version: 1, reviews });

describe("reviewCards", () => {
  it("only failed runs, newest first; the card has the PR, the failed step and the label", () => {
    const old = fakeTrace({ capturedAt: "2026-11-20T10:00:00.000Z", repo: "acme/shop" });
    const recent = fakeTrace({ capturedAt: "2026-11-22T10:00:00.000Z", repro: "reproduced" });
    const passed = fakeTrace({ status: "passed" });
    const cards = reviewCards([old, passed, recent], { [old.runId]: "false_alarm" });
    assert.deepEqual(
      cards.map((c) => c.runId),
      [recent.runId, old.runId],
    );
    const c = cards[1]!;
    assert.equal(c.site, "shop-git-feat.vercel.app");
    assert.equal(c.repo, "acme/shop");
    assert.equal(c.prTitle, "Compact cart");
    assert.equal(c.autoLabel, "false_alarm");
    assert.deepEqual(c.failedSteps, [
      {
        step: 0,
        action: "assert_text",
        input: '{"text":"Total: $59.90"}',
        error: 'Expected text not found: "Total: $59.90"',
      },
    ]);
    assert.equal(cards[0]!.reproduction, "reproduced");
  });
});

describe("finalLabel", () => {
  it("a manual label beats the automatic one; not sure counts as unlabeled", () => {
    const id = uuid();
    const auto = { [id]: "confirmed_bug" as const };
    assert.deepEqual(finalLabel(id, {}, auto), { label: "confirmed_bug", source: "auto" });
    assert.deepEqual(finalLabel(id, { [id]: { verdict: "false_alarm" } }, auto), {
      label: "false_alarm",
      source: "manual",
    });
    assert.equal(finalLabel(id, { [id]: { verdict: "unsure" } }, auto), null);
    assert.equal(finalLabel(uuid(), {}, {}), null);
  });
});

describe("wilson", () => {
  it("known values; the interval is wide on little data", () => {
    const r = wilson(2, 10)!;
    assert.ok(Math.abs(r.low - 0.0567) < 0.001 && Math.abs(r.high - 0.5098) < 0.001);
    const big = wilson(200, 1000)!;
    assert.ok(big.high - big.low < r.high - r.low);
    assert.equal(wilson(0, 0), null);
    assert.equal(wilson(0, 5)!.low, 0);
  });
});

describe("falseAlarmReport", () => {
  it("rate, categories, device and site breakdown, comparison with reproduction, label file", () => {
    const fa1 = fakeTrace({ repo: "acme/shop", device: "iphone_17_pro", repro: "not_reproduced" });
    const fa2 = fakeTrace({ repo: "acme/shop", repro: "not_reproduced" });
    const fa3 = fakeTrace({ repo: "beta/store" });
    const bug1 = fakeTrace({ repo: "acme/shop", repro: "reproduced" });
    const bugAuto = fakeTrace({ repo: "beta/store", repro: "reproduced" });
    const unsure = fakeTrace({});
    const unlabeled = fakeTrace({});
    const passed = fakeTrace({ status: "passed" });
    const r = falseAlarmReport(
      [fa1, fa2, fa3, bug1, bugAuto, unsure, unlabeled, passed],
      review({
        [fa1.runId]: { verdict: "false_alarm", category: "timing" },
        [fa2.runId]: { verdict: "false_alarm", category: "timing" },
        [fa3.runId]: { verdict: "false_alarm", category: "format" },
        [bug1.runId]: { verdict: "real_bug" },
        [unsure.runId]: { verdict: "unsure" },
      }),
      { [bugAuto.runId]: "confirmed_bug", [fa3.runId]: "confirmed_bug" },
    );
    assert.equal(r.failedRuns, 7);
    assert.equal(r.labeled, 5);
    assert.equal(r.falseAlarms, 3);
    assert.equal(r.realBugs, 2);
    assert.equal(r.unlabeled, 2);
    assert.equal(r.unsure, 1);
    assert.deepEqual([r.manual, r.auto], [4, 1]);
    assert.equal(r.rate, 0.6);
    assert.deepEqual(
      r.byCategory.map((c) => [c.category, c.count]),
      [
        ["timing", 2],
        ["format", 1],
      ],
    );
    assert.deepEqual(r.byCategory[0]!.examples, [fa1.runId, fa2.runId]);
    assert.deepEqual(r.bySite, [
      { key: "acme/shop", falseAlarms: 2, labeled: 3 },
      { key: "beta/store", falseAlarms: 1, labeled: 2 },
    ]);
    assert.deepEqual(r.byDevice, [
      { key: "desktop", falseAlarms: 2, labeled: 4 },
      { key: "iphone_17_pro", falseAlarms: 1, labeled: 1 },
    ]);
    assert.deepEqual(r.reproduction, [
      { status: "none", falseAlarms: 1, realBugs: 0 },
      { status: "not_reproduced", falseAlarms: 2, realBugs: 0 },
      { status: "reproduced", falseAlarms: 0, realBugs: 2 },
    ]);
    assert.deepEqual(r.labels, {
      [fa1.runId]: "false_alarm",
      [fa2.runId]: "false_alarm",
      [fa3.runId]: "false_alarm",
      [bug1.runId]: "confirmed_bug",
      [bugAuto.runId]: "confirmed_bug",
    });
  });

  it("no rate without labels", () => {
    const r = falseAlarmReport([fakeTrace({})]);
    assert.equal(r.rate, null);
    assert.equal(r.interval, null);
    assert.equal(r.unlabeled, 1);
  });
});

describe("parseReviewFile", () => {
  it("skips invalid entries, drops a category on non-false-alarms, throws on a broken file", () => {
    const id = uuid();
    const { file, skipped } = parseReviewFile({
      version: 1,
      reviews: {
        [id]: { verdict: "real_bug", category: "timing", note: "  ok  " },
        "not-a-uuid": { verdict: "real_bug" },
        [uuid()]: { verdict: "maybe" },
      },
    });
    assert.equal(skipped, 2);
    assert.deepEqual(file.reviews, { [id]: { verdict: "real_bug", note: "  ok  " } });
    assert.throws(() => parseReviewFile({ reviews: {} }), /not a review file/);
  });
});
