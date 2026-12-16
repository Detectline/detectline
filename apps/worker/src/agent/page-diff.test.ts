/**
 * Page diff mode: the diff text and the full page / diff decision.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  diffPageViews,
  PAGE_CHANGES_HEADER,
  PAGE_DIFF_MAX_DIFFS,
  PAGE_UNCHANGED_TEXT,
  pageKey,
  PageViewTracker,
} from "./page-diff";

/** A realistically sized cart view: the changing part is a small piece of the page. */
function cartView(opts: { total?: string; discount?: string; url?: string; extra?: string } = {}) {
  const rows = Array.from(
    { length: 30 },
    (_, i) => `  - row "Product ${i + 1} 1 adet ${100 + i},00 TL":\n    - cell "Product ${i + 1}"`,
  ).join("\n");
  return [
    `URL: ${opts.url ?? "https://shop.example/cart"}`,
    "Title: Cart",
    "",
    '- banner:\n  - link "Home":\n    - /url: /',
    '- main:\n  - heading "Cart" [level=1]',
    `  - table:\n${rows}`,
    '  - region "Totals":',
    `    - text: "İndirim ${opts.discount ?? "0,00 TL"}"`,
    `    - text: "Toplam ${opts.total ?? "4.935,00 TL"}"`,
    ...(opts.extra ? [opts.extra] : []),
    '  - button "Ödeme"',
  ].join("\n");
}

describe("diffPageViews", () => {
  it("writes changed lines with their ancestors; empty if the same", () => {
    const a = cartView();
    const b = cartView({ total: "4.441,50 TL", discount: "493,50 TL" });
    assert.equal(diffPageViews(a, a), "");
    assert.equal(
      diffPageViews(a, b),
      [
        'In: - main > - region "Totals"',
        '  removed: - text: "İndirim 0,00 TL"',
        '  removed: - text: "Toplam 4.935,00 TL"',
        '  added:   - text: "İndirim 493,50 TL"',
        '  added:   - text: "Toplam 4.441,50 TL"',
      ].join("\n"),
    );
  });

  it("relative indentation is kept for nested added elements", () => {
    const a = cartView();
    const b = cartView({ extra: '  - alert:\n    - text: "Kupon uygulandı"' });
    assert.equal(
      diffPageViews(a, b),
      ["In: - main", "  added:   - alert:", '  added:     - text: "Kupon uygulandı"'].join("\n"),
    );
  });

  it("an empty-line-only change isn't reported", () => {
    assert.equal(diffPageViews("URL: x\n\n- a", "URL: x\n\n\n- a"), "");
  });
});

describe("pageKey", () => {
  it("address (without #), active iframe and active tab", () => {
    assert.equal(
      pageKey("URL: https://a/cart#x\nTitle: t"),
      pageKey("URL: https://a/cart\nTitle: u"),
    );
    assert.notEqual(pageKey("URL: https://a/cart"), pageKey("URL: https://a/cart?step=2"));
    assert.notEqual(
      pageKey("URL: https://a/pay\n- x"),
      pageKey("URL: https://a/pay\n- x\n\n[Active iframe (https://psp/frame)]:\n- y"),
    );
    assert.notEqual(
      pageKey("Tabs: [0, current] https://a/  [1] https://b/\nURL: https://a/"),
      pageKey("Tabs: [0] https://a/  [1, current] https://b/\nURL: https://a/"),
    );
  });
});

describe("PageViewTracker", () => {
  it("always the full page when off (the current behavior)", () => {
    const t = new PageViewTracker(false);
    for (const view of [cartView(), cartView(), cartView({ total: "1 TL" })]) {
      assert.deepEqual(t.next(view), { kind: "full", text: `Page:\n${view}` });
    }
  });

  it("on the same page a diff or 'unchanged'; a full page again after the limit", () => {
    const t = new PageViewTracker(true);
    assert.equal(t.next(cartView()).kind, "full");
    assert.deepEqual(t.next(cartView()), { kind: "diff", text: PAGE_UNCHANGED_TEXT });
    const changed = t.next(cartView({ total: "1,00 TL" }));
    assert.equal(changed.kind, "diff");
    assert.ok(changed.text.startsWith(`${PAGE_CHANGES_HEADER}\n`));
    // The next diff is computed against the previous view
    const back = t.next(cartView({ total: "2,00 TL" }));
    assert.match(
      back.text,
      /removed: - text: "Toplam 1,00 TL"\n {2}added: {3}- text: "Toplam 2,00 TL"/,
    );
    // At most PAGE_DIFF_MAX_DIFFS diffs after the last full page
    for (let i = 3; i < PAGE_DIFF_MAX_DIFFS; i++) assert.equal(t.next(cartView()).kind, "diff");
    assert.equal(t.next(cartView()).kind, "full");
    assert.equal(t.next(cartView()).kind, "diff");
  });

  it("a full page when the address changes, the page was truncated or the diff is too large", () => {
    const t = new PageViewTracker(true);
    t.next(cartView());
    assert.equal(t.next(cartView({ url: "https://shop.example/checkout" })).kind, "full");
    assert.equal(
      t.next(`${cartView({ url: "https://shop.example/checkout" })}\n...(truncated)`).kind,
      "full",
    );

    const small = new PageViewTracker(true);
    small.next("URL: https://a/\nTitle: t\n\n- text: one");
    assert.equal(small.next("URL: https://a/\nTitle: t\n\n- text: two").kind, "full");
  });
});
