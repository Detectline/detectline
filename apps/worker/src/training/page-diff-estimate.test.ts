/**
 * Page diff mode cost estimate: counts and calculation with price multipliers.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { RunTrainingTrace } from "@detectline/shared";
import { PAGE_UNCHANGED_TEXT, PageViewTracker } from "../agent/page-diff";
import {
  estimatePageDiff,
  PRICE_CACHE_READ,
  PRICE_CACHE_WRITE,
  PRICE_INPUT,
} from "./page-diff-estimate";

const view = (total: string, url = "https://a/cart") =>
  [
    `URL: ${url}`,
    "Title: Cart",
    "",
    ...Array.from({ length: 40 }, (_, i) => `- text: "Product ${i} ${100 + i},00 TL"`),
    `- text: "Toplam ${total}"`,
  ].join("\n");

const trace = (views: string[], extraCacheTurn = false) =>
  ({
    turns: [
      ...(extraCacheTurn ? [{ kind: "step_cache", pageSnapshot: "ignored" }] : []),
      ...views.map((v) => ({ kind: "model_step", pageSnapshot: v })),
    ],
  }) as unknown as RunTrainingTrace;

describe("estimatePageDiff", () => {
  it("full / diff / unchanged are counted; cost is calculated with price multipliers", () => {
    const views = [view("1"), view("1"), view("2"), view("2", "https://a/checkout")];
    const e = estimatePageDiff([trace(views, true)]);
    assert.equal(e.runs, 1);
    assert.equal(e.decisions, 4, "a step_cache turn isn't counted");
    assert.deepEqual([e.fullViews, e.diffViews, e.unchangedViews], [2, 1, 1]);

    // The expected calculation, by hand with the same decisions
    const t = new PageViewTracker(true);
    const d = views.map((v) => t.next(v));
    assert.equal(d[1]!.text, PAGE_UNCHANGED_TEXT);
    const off = views.reduce((sum, v) => sum + `Page:\n${v}`.length * PRICE_INPUT, 0);
    const full0 = d[0]!.text.length;
    const on =
      full0 * PRICE_CACHE_WRITE +
      (full0 * PRICE_CACHE_READ + d[1]!.text.length * PRICE_CACHE_WRITE) +
      ((full0 + d[1]!.text.length) * PRICE_CACHE_READ + d[2]!.text.length * PRICE_CACHE_WRITE) +
      d[3]!.text.length * PRICE_CACHE_WRITE;
    assert.equal(e.offCost, off);
    assert.ok(Math.abs(e.onCost - on) < 1e-9);
    assert.ok(e.onCost < e.offCost);
  });

  it("a trace without decisions isn't counted", () => {
    assert.equal(estimatePageDiff([trace([])]).runs, 0);
  });
});
