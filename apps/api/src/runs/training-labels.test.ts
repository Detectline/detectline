import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { StepResult } from "@detectline/shared";
import { bugKey, labelRun, type LabelBug } from "./training-labels";

const check = (label: string, ok: boolean, page = "/cart"): StepResult =>
  ({
    index: 0,
    action: "check_amount",
    input: { label, formula: "1" },
    detail: ok ? "ok" : "Error: wrong",
    ok,
    page,
  }) as StepResult;

const bug = (
  target: string,
  status: string,
  fixedSha: string | null = null,
  dismissalTrusted = true,
): LabelBug => ({
  repoId: 1,
  check: "check_amount",
  targetNorm: target.toLowerCase(),
  page: "/cart",
  status,
  fixedSha,
  dismissalTrusted,
});
const map = (...bugs: LabelBug[]) =>
  new Map(bugs.map((b) => [bugKey(b.repoId, b.check, b.targetNorm, b.page), b]));
const run = (steps: StepResult[], status = "failed", headSha = "aaa") => ({
  id: "r",
  status,
  repoId: 1,
  headSha,
  steps,
});

describe("labelRun", () => {
  it("a problem fixed in a later commit: confirmed_bug", () => {
    assert.equal(
      labelRun(run([check("VAT", false)]), map(bug("vat", "fixed", "bbb"))),
      "confirmed_bug",
    );
  });

  it("a check passing on the same commit doesn't count as fixed", () => {
    assert.equal(labelRun(run([check("VAT", false)]), map(bug("vat", "fixed", "aaa"))), null);
  });

  it("a problem marked as a false alarm: false_alarm (even if other checks were fixed)", () => {
    const bugs = map(bug("vat", "fixed", "bbb"), bug("total", "dismissed"));
    assert.equal(labelRun(run([check("VAT", false), check("Total", false)]), bugs), "false_alarm");
  });

  it("an untrusted false-alarm mark gives no label", () => {
    assert.equal(
      labelRun(run([check("Total", false)]), map(bug("total", "dismissed", null, false))),
      null,
    );
    // One trusted, one not: the trusted mark is enough
    const bugs = map(bug("vat", "dismissed", null, false), bug("total", "dismissed"));
    assert.equal(labelRun(run([check("VAT", false), check("Total", false)]), bugs), "false_alarm");
  });

  it("a still open or unrecorded problem: no label", () => {
    assert.equal(labelRun(run([check("VAT", false)]), map(bug("vat", "open"))), null);
    assert.equal(labelRun(run([check("VAT", false)]), map()), null);
  });

  it("one problem fixed, another open: no label", () => {
    const bugs = map(bug("vat", "fixed", "bbb"), bug("total", "open"));
    assert.equal(labelRun(run([check("VAT", false), check("Total", false)]), bugs), null);
  });

  it("a check that passed later doesn't count as failed; passing runs and problems without checks aren't labeled", () => {
    assert.equal(
      labelRun(
        run([check("VAT", false), check("VAT", true), check("Total", false)]),
        map(bug("total", "fixed", "bbb")),
      ),
      "confirmed_bug",
    );
    assert.equal(labelRun(run([check("VAT", true)], "passed"), map()), null);
    assert.equal(labelRun(run([]), map()), null);
  });
});
