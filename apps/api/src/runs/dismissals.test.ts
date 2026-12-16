import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { RunReproduction, StepResult } from "@detectline/shared";
import { dismissalTrusted, reproducedKeys, repoTrust } from "./dismissals";

const step = (index: number, label: string, ok = false, page = "/cart"): StepResult =>
  ({
    index,
    action: "check_amount",
    input: { label, formula: "1" },
    detail: ok ? "ok" : "Error: wrong",
    ok,
    page,
  }) as StepResult;

const repro = (
  status: RunReproduction["status"],
  checks: { step: number; failedAgain: boolean }[],
): RunReproduction =>
  ({ status, checks: checks.map((c) => ({ ...c, action: "check_amount" })) }) as RunReproduction;

describe("trust in false-alarm marks", () => {
  it("ids of checks that failed again in the retry", () => {
    const steps = [step(2, "VAT"), step(3, "Total"), step(4, "Shipping")];
    const keys = reproducedKeys(
      steps,
      repro("partial", [
        { step: 2, failedAgain: true },
        { step: 3, failedAgain: false },
      ]),
    );
    assert.deepEqual([...keys], ["check_amount|vat|/cart"]);
    assert.equal(
      reproducedKeys(steps, repro("not_reproduced", [{ step: 2, failedAgain: true }])).size,
      0,
    );
    assert.equal(reproducedKeys(steps, null).size, 0);
    assert.equal(
      reproducedKeys(steps, repro("reproduced", [{ step: 99, failedAgain: true }])).size,
      0,
    );
  });

  it("repository marks: too many false alarms or too many overturned marks lower trust", () => {
    assert.deepEqual(repoTrust({ bugs: 20, dismissed: 5, overturned: 0 }), { trusted: true });
    assert.equal(repoTrust({ bugs: 20, dismissed: 11, overturned: 0 }).trusted, false);
    // The ratio rule doesn't apply to repositories with few problems
    assert.equal(repoTrust({ bugs: 4, dismissed: 4, overturned: 0 }).trusted, true);
    assert.equal(repoTrust({ bugs: 30, dismissed: 3, overturned: 3 }).trusted, false);
  });

  it("a single mark: untrusted if reproduced or overturned", () => {
    const ok = { dismissedDespiteRepro: false, dismissalOverturned: false };
    assert.equal(dismissalTrusted(ok, true), true);
    assert.equal(dismissalTrusted(ok, false), false);
    assert.equal(dismissalTrusted({ ...ok, dismissedDespiteRepro: true }, true), false);
    assert.equal(dismissalTrusted({ ...ok, dismissalOverturned: true }, true), false);
  });
});
