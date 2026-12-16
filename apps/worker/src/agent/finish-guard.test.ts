/**
 * finish warnings and the repeat guard, independent of the loop: rule order, each rule applying once,
 * false-alarm matching and the result.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type {
  AccessibilityFinding,
  DoubleSubmitProbe,
  DuplicateRequest,
  PageProblem,
  VisualFinding,
} from "@detectline/shared";
import type { PageProblemWatcher } from "../browser/page-problems";
import { SecretScrubber } from "../privacy/scrub";
import { FinishGuard } from "./finish-guard";

function watcher(problems: PageProblem[] = []): PageProblemWatcher {
  return {
    settle: async () => {},
    drain: () => [],
    all: () => problems,
    reset: () => {},
  };
}

const deps = (
  problems: PageProblem[] = [],
  looksUsed = false,
  visualFindings: VisualFinding[] = [],
  duplicateRequests: DuplicateRequest[] = [],
  doubleSubmit?: DoubleSubmitProbe,
  accessibilityFindings: AccessibilityFinding[] = [],
) => ({
  pageProblems: watcher(problems),
  scrubber: new SecretScrubber(),
  looksUsed,
  visualFindings,
  duplicateRequests,
  ...(doubleSubmit ? { doubleSubmit } : {}),
  accessibilityFindings,
});

const invisibleTotal: VisualFinding = {
  kind: "low_contrast",
  path: "/cart",
  message: `On /cart users can't read the text "Total: $20.00"`,
  text: "Total: $20.00",
  contrast: 1,
};

const pass = { passed: true, summary: "ok", prChange: "checked" };
const fail = { passed: false, summary: "broken" };
const github = {
  installationId: 1,
  repo: "acme/shop",
  prNumber: 7,
  prTitle: "Coupon",
  prBody: "",
  headSha: "abc",
};

function guard(over: Partial<ConstructorParameters<typeof FinishGuard>[0]> = {}) {
  return new FinishGuard({
    falseAlarms: [],
    currentPath: () => "/cart",
    github: undefined,
    ...over,
  });
}

describe("FinishGuard", () => {
  it("hasEvidence: a check that passed later isn't evidence; open checks and measurements are", async () => {
    const g = guard();
    const text = { text: "Total: $20.00" };
    assert.equal(await g.hasEvidence(deps()), false);
    g.recordCachedCheckFailure(0, "missing", "assert_text", text);
    assert.equal(await g.hasEvidence(deps()), true);
    g.afterStep("assert_text", text, false);
    g.afterStep("assert_text", text, true);
    assert.equal(await g.hasEvidence(deps()), false);

    assert.equal(await g.hasEvidence(deps([], false, [invisibleTotal])), true);
    const dup = { method: "POST", path: "/orders", count: 2 } as DuplicateRequest;
    assert.equal(await g.hasEvidence(deps([], false, [], [dup])), true);
    const probe = (status: string) => ({ status }) as unknown as DoubleSubmitProbe;
    assert.equal(await g.hasEvidence(deps([], false, [], [], probe("duplicated"))), true);
    assert.equal(await g.hasEvidence(deps([], false, [], [], probe("inconclusive"))), false);
  });

  it("clean run: no warnings, no unresolved checks", async () => {
    const g = guard();
    assert.equal(await g.challenge(pass, deps()), null);
    assert.deepEqual(g.unresolved(), []);
  });

  it("the first passed=false after finding a problem continues the flow; the second is accepted", async () => {
    const g = guard();
    g.recordFailure(
      "check_amount",
      { label: "VAT" },
      3,
      "VAT does not match. Amounts on the page: 1",
    );
    // In the loop the step end is recorded after a failed check too (open problem)
    g.afterStep("check_amount", { label: "VAT" }, false);
    assert.match((await g.challenge(fail, deps()))!, /^Not finished yet\. You found problems/);
    assert.equal(await g.challenge(fail, deps()), null);
  });

  it("passed=false without evidence is questioned once; a hint is added if a screenshot was looked at", async () => {
    const g = guard();
    const msg = (await g.challenge(fail, deps([], true)))!;
    assert.match(msg, /none of your checks shows one/);
    assert.match(msg, /If the problem is visual/);
    assert.equal(await g.challenge(fail, deps()), null);
    // A page error is evidence too: no warning while there is one
    const withError = guard();
    const error: PageProblem = { kind: "server_error", message: "GET / returned 500" };
    assert.equal(await withError.challenge(fail, deps([error])), null);
  });

  it("on a phone without an overflow measurement the screenshot hint says there's no overflow", async () => {
    const noOverflow = /found no content wider than the screen/;
    // Phone, no measurement: a note is added to the hint
    const phone = await guard({ overflowMeasured: true }).challenge(fail, deps([], true));
    assert.match(phone!, /If the problem is visual/);
    assert.match(phone!, noOverflow);
    // Overflow isn't measured on desktop: no note
    const desktop = await guard().challenge(fail, deps([], true));
    assert.doesNotMatch(desktop!, noOverflow);
    // With a measured overflow on the phone there's no warning anyway (evidence)
    const overflow: VisualFinding = {
      kind: "layout_overflow",
      path: "/cart",
      message: "On /cart the page is wider than the screen",
    };
    assert.equal(
      await guard({ overflowMeasured: true }).challenge(fail, deps([], true, [overflow])),
      null,
    );
    // No warning with another kind of visual measurement (contrast) either; the hint note only makes
    // sense with no measurement at all
    assert.equal(
      await guard({ overflowMeasured: true }).challenge(fail, deps([], true, [invisibleTotal])),
      null,
    );
  });

  it("in a PR test, passed=true without verifying the change is sent back once", async () => {
    const g = guard({ github });
    const msg = (await g.challenge({ passed: true, summary: "ok" }, deps()))!;
    assert.match(msg, /haven't verified the change this pull request makes \("Coupon"\)/);
    assert.equal(await g.challenge({ passed: true, summary: "ok" }, deps()), null);
  });

  it("passed=true with a failed check: warning, then failed if still unresolved", async () => {
    const g = guard();
    g.recordFailure(
      "assert_text",
      { text: "x" },
      2,
      'Expected text not found: "x". Amounts on the page: 9',
    );
    const msg = (await g.challenge(pass, deps()))!;
    assert.match(
      msg,
      /These checks failed during the test: Expected text not found: "x"\.\. If they/,
    );
    assert.equal(await g.challenge(pass, deps()), null);
    assert.equal(g.unresolved().length, 1);
    // A later successful check (the model corrected its own expectation) resolves it
    g.recordSuccess("assert_text", 5);
    assert.deepEqual(g.unresolved(), []);
  });

  it("passed=true with page errors is warned once", async () => {
    const g = guard();
    const error: PageProblem = { kind: "js_error", message: "TypeError: x is undefined" };
    const msg = (await g.challenge(pass, deps([error])))!;
    assert.match(msg, /produced these errors.*JavaScript error: TypeError: x is undefined/);
    assert.equal(await g.challenge(pass, deps([error])), null);
  });

  it("rules apply in order: PR change first, then failed checks, then page errors", async () => {
    const g = guard({ github });
    g.recordFailure("check_amount", { label: "Total" }, 1, "Total does not match");
    const error: PageProblem = { kind: "server_error", message: "POST /api returned 500" };
    const order: string[] = [];
    for (let i = 0; i < 4; i++) {
      const m = await g.challenge({ passed: true, summary: "ok" }, deps([error]));
      order.push(m ? m.split(" ").slice(0, 4).join(" ") : "null");
    }
    assert.deepEqual(order, [
      "Not finished. You haven't",
      "Not finished. These checks",
      "Not finished. The site",
      "null",
    ]);
  });

  it("passed=true with a visual finding is warned once; the finding counts as evidence", async () => {
    const g = guard();
    const msg = (await g.challenge(pass, deps([], false, [invisibleTotal])))!;
    assert.match(msg, /^Not finished\. These visual problems were measured in the browser/);
    assert.match(msg, /users can't read the text "Total: \$20\.00"/);
    assert.equal(await g.challenge(pass, deps([], false, [invisibleTotal])), null);
    // The passed=false-without-evidence rule counts the visual finding as evidence
    assert.equal(await guard().challenge(fail, deps([], false, [invisibleTotal])), null);
    assert.match((await guard().challenge(fail, deps()))!, /none of your checks shows one/);
  });

  it("the visual finding rule comes last: page errors first", async () => {
    const g = guard();
    const error: PageProblem = { kind: "js_error", message: "TypeError: x is undefined" };
    const order: string[] = [];
    for (let i = 0; i < 3; i++) {
      const m = await g.challenge(pass, deps([error], false, [invisibleTotal]));
      order.push(m ? m.split(" ").slice(0, 4).join(" ") : "null");
    }
    assert.deepEqual(order, ["Not finished. The site", "Not finished. These visual", "null"]);
  });

  it("double submission and double click: after page errors, before visual findings, once each", async () => {
    const g = guard();
    const error: PageProblem = { kind: "js_error", message: "TypeError: x is undefined" };
    const dup = { method: "POST", path: "/api/order", count: 2 };
    const probe: DoubleSubmitProbe = {
      status: "duplicated",
      target: { role: "button", name: "Place order" },
      request: dup,
      durationMs: 10,
    };
    const messages: string[] = [];
    for (let i = 0; i < 5; i++) {
      const m = await g.challenge(pass, deps([error], false, [invisibleTotal], [dup], probe));
      messages.push(m ?? "null");
    }
    assert.deepEqual(
      messages.map((m) => m.split(" ").slice(0, 4).join(" ")),
      [
        "Not finished. The site",
        "Not finished. During the",
        "Not finished. In a",
        "Not finished. These visual",
        "null",
      ],
    );
    assert.match(messages[1]!, /POST \/api\/order was sent 2 times/);
    assert.match(messages[2]!, /the button "Place order" was double-clicked/);
    assert.match(messages[2]!, /POST \/api\/order was sent 2 times/);
  });

  it("a double submission counts as evidence; a guarded attempt doesn't", async () => {
    const dup = { method: "POST", path: "/api/order", count: 2 };
    assert.equal(await guard().challenge(fail, deps([], false, [], [dup])), null);
    const duplicated: DoubleSubmitProbe = { status: "duplicated", durationMs: 1 };
    assert.equal(await guard().challenge(fail, deps([], false, [], [], duplicated)), null);
    const guarded: DoubleSubmitProbe = { status: "guarded", durationMs: 1 };
    assert.match(
      (await guard().challenge(fail, deps([], false, [], [], guarded)))!,
      /none of your checks shows one/,
    );
    assert.equal(await guard().challenge(pass, deps([], false, [], [], guarded)), null);
  });

  it("accessibility findings don't block finish and aren't evidence for passed=false", async () => {
    const unnamed: AccessibilityFinding = {
      kind: "unnamed_control",
      path: "/cart",
      role: "button",
      count: 1,
      message: "On /cart a button has no accessible name",
    };
    assert.equal(
      await guard().challenge(pass, deps([], false, [], [], undefined, [unnamed])),
      null,
    );
    assert.match(
      (await guard().challenge(fail, deps([], false, [], [], undefined, [unnamed])))!,
      /none of your checks shows one/,
    );
  });

  it("a check the team marked 'not a bug' doesn't count as failed and leaves no open problem", async () => {
    const g = guard({
      falseAlarms: [
        {
          id: "00000000-0000-4000-8000-000000000001",
          ref: "F1",
          page: "/cart",
          check: "check_amount",
          target: "Shipping",
          description: "Free over $50",
        },
      ],
    });
    const input = { label: "Shipping", formula: "5.90" };
    assert.equal(g.isKnownFalseAlarm("check_amount", input), true);
    g.recordFailure("check_amount", input, 1, "Shipping does not match");
    g.afterStep("check_amount", input, false);
    assert.deepEqual(g.unresolved(), []);
    // No open problem: passed=false without evidence is questioned
    assert.match((await g.challenge(fail, deps()))!, /none of your checks shows one/);
  });

  it("a 'must not appear' check isn't closed by a passing check of the same text", async () => {
    const g = guard();
    const absent = { text: "Thank you for your order", negate: true };
    const present = { text: "Thank you for your order" };
    g.recordFailure("assert_text", absent, 1, "Text that should not be shown is on the page");
    g.afterStep("assert_text", absent, false);
    // The model also verifies that the same confirmation text appears: the problem must stay open
    g.afterStep("assert_text", present, true);
    assert.equal(await g.hasEvidence(deps()), true);
    // There's an open problem: no evidence question, only the keep-going warning
    assert.match((await g.challenge(fail, deps()))!, /Not finished yet/);
    assert.equal(await g.challenge(fail, deps()), null);
    // It closes if the same "must not appear" check passes later
    g.afterStep("assert_text", absent, true);
    assert.equal(await g.hasEvidence(deps()), false);
  });

  it("the evidence question says the passing check showed no problem, and mentions negate", async () => {
    const msg = await guard().challenge(fail, deps());
    assert.match(msg!, /A check that passes does not show a problem/);
    assert.match(msg!, /negate=true/);
  });

  it("a measured unusable control is evidence: no passed=false-without-evidence question", async () => {
    const g = guard();
    const controlFindings = [
      {
        step: 3,
        action: "click",
        role: "link",
        name: "Checkout",
        path: "/cart",
        reason: "hidden" as const,
        detail: "display: none",
      },
    ];
    assert.equal(await g.hasEvidence(deps()), false);
    assert.equal(await g.hasEvidence({ ...deps(), controlFindings }), true);
    assert.equal(await g.challenge(fail, { ...deps(), controlFindings }), null);
  });

  it("false-alarm matching by check type: assert_text and assert_text_absent are separate", () => {
    const alarm = (check: string) => ({
      id: "00000000-0000-4000-8000-000000000002",
      ref: "F2",
      page: "/cart",
      check,
      target: "Sold out",
      description: "",
    });
    const shown = { text: "Sold out" };
    const absent = { text: "Sold out", negate: true };
    const g1 = guard({ falseAlarms: [alarm("assert_text_absent")] });
    assert.equal(g1.isKnownFalseAlarm("assert_text", absent), true);
    assert.equal(g1.isKnownFalseAlarm("assert_text", shown), false);
    const g2 = guard({ falseAlarms: [alarm("assert_text")] });
    assert.equal(g2.isKnownFalseAlarm("assert_text", shown), true);
    assert.equal(g2.isKnownFalseAlarm("assert_text", absent), false);
  });

  it("repeat guard: the same check is skipped until the page changes, told to keep going on the 3rd repeat", () => {
    const g = guard();
    const input = { text: "Total" };
    assert.equal(g.skipMessage("assert_text", input), null);
    g.afterStep("assert_text", input, true);
    assert.match(g.skipMessage("assert_text", input)!, /^Skipped: this exact check already passed/);
    g.skipMessage("assert_text", input);
    assert.match(g.skipMessage("assert_text", input)!, /You are repeating checks/);
    // look doesn't change the page: the guard stays; a click changes the page: the guard lifts
    g.afterStep("look", {}, true);
    assert.notEqual(g.skipMessage("assert_text", input), null);
    g.afterStep("click", { role: "button", name: "Apply" }, true);
    assert.equal(g.skipMessage("assert_text", input), null);
    // Actions are never skipped
    assert.equal(g.skipMessage("click", { role: "button", name: "Apply" }), null);
  });
});

describe("evidence of a failed run (RunResult.evidence)", () => {
  const amount = { label: "Total", expected: "$20.00" };

  it("unproven without evidence; challenged if warned, looked if a screenshot was looked at", async () => {
    const g = guard();
    assert.deepEqual(await g.evidence(deps(), false), {
      kinds: [],
      unproven: true,
      challenged: false,
      looked: false,
    });
    assert.match((await g.challenge(fail, deps()))!, /none of your checks shows one/);
    assert.deepEqual(await g.evidence(deps(), true), {
      kinds: [],
      unproven: true,
      challenged: true,
      looked: true,
    });
  });

  it("open failed checks, checks from the cache and measurements are written as evidence kinds", async () => {
    const g = guard();
    g.recordFailure("check_amount", amount, 1, "Total is $25.00, expected $20.00");
    g.afterStep("check_amount", amount, false);
    g.recordCachedCheckFailure(2, "Missing text", "assert_text", { text: "Shipped" });
    const error: PageProblem = { kind: "js_error", message: "TypeError: x is undefined" };
    const dup: DuplicateRequest = { method: "POST", path: "/api/order", count: 2 };
    const e = await g.evidence(
      {
        ...deps([error], false, [invisibleTotal], [dup], {
          status: "duplicated",
          request: dup,
          durationMs: 1,
        }),
        controlFindings: [{} as never],
      },
      false,
    );
    assert.deepEqual(e.kinds, [
      "failed_check",
      "cached_check",
      "page_error",
      "visual_measured",
      "duplicate_request",
      "double_submit",
      "unusable_control",
    ]);
    assert.equal(e.unproven, false);
  });

  it("a check that passed later with the same label isn't evidence", async () => {
    const g = guard();
    g.recordFailure("check_amount", amount, 1, "Total is $25.00, expected $20.00");
    g.afterStep("check_amount", amount, false);
    g.afterStep("check_amount", { ...amount, expected: "$25.00" }, true);
    assert.equal((await g.evidence(deps(), false)).unproven, true);
  });
});
