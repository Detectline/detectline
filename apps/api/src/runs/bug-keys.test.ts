import assert from "node:assert/strict";
import { test } from "node:test";
import type { StepResult } from "@detectline/shared";
import { diffChecks, finalChecks } from "./bug-keys";

const step = (
  action: string,
  input: Record<string, unknown>,
  ok: boolean,
  page = "/cart",
): StepResult => ({
  index: 0,
  action,
  input,
  ok,
  detail: ok ? "Matches" : "Error: Total shows $54.00, expected $59.90",
  page,
});

test("finalChecks: the last result of the same check wins; page and negate are separate keys", () => {
  const out = finalChecks([
    step("check_amount", { label: "Total", formula: "1" }, false),
    step("check_amount", { label: "total", formula: "2" }, true), // the agent fixed its own formula
    step("check_amount", { label: "Total" }, false, "/checkout"),
    step("assert_text", { text: "Thank you" }, true, "/done?x=1"),
    step("assert_text", { text: "Error", negate: true }, false, "/done"),
    step("click", { name: "Pay" }, true),
  ]);
  const byKey = Object.fromEntries(
    out.map((o) => [`${o.check}|${o.target.toLowerCase()}|${o.page}`, o.ok]),
  );
  assert.deepEqual(byKey, {
    "check_amount|total|/cart": true,
    "check_amount|total|/checkout": false,
    "assert_text|thank you|/done": true,
    "assert_text_absent|error|/done": false,
  });
  assert.equal(
    out.find((o) => o.page === "/checkout")!.detail,
    "Total shows $54.00, expected $59.90",
  );
});

test("two tests' checks are aligned: broke first, then fixed, new, gone, same", () => {
  const chk = (label: string, ok: boolean, page = "/cart"): StepResult => ({
    index: 1,
    action: "check_amount",
    input: { label },
    detail: ok ? "ok" : `Error: ${label} is wrong`,
    ok,
    page,
  });
  const rows = diffChecks(
    [chk("Total", true), chk("VAT", false), chk("Shipping", true), chk("Old", true)],
    [chk("Total", false), chk("VAT", true), chk("Shipping", true), chk("New", true, "/done")],
  );
  assert.deepEqual(
    rows.map((r) => [r.target, r.change]),
    [
      ["Total", "broke"],
      ["VAT", "fixed"],
      ["New", "new"],
      ["Old", "gone"],
      ["Shipping", "same"],
    ],
  );
  assert.deepEqual(rows[0]!.after, { ok: false, detail: "Total is wrong" });
  assert.equal(rows[2]!.before, null);
});
