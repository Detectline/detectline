/**
 * The visual findings collector: overflow from the Layout line, unreadable text from the Visibility
 * measurement; once per page + problem, with text from the site masked.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { VisualFindings } from "./visual-findings";

describe("VisualFindings", () => {
  it("extracts an overflow finding from the Layout line, once per page", () => {
    const v = new VisualFindings();
    const view =
      "URL: https://shop.test/cart?x=1\nLayout: the page is 640px wide but the screen is 360px; users must scroll sideways.\n- heading";
    v.recordOverflow("https://shop.test/cart?x=1", view);
    v.recordOverflow("https://shop.test/cart", view);
    v.recordOverflow("https://shop.test/", "URL: https://shop.test/\n- heading");
    assert.deepEqual(v.all(), [
      {
        kind: "layout_overflow",
        path: "/cart",
        message:
          "On /cart the page is 640px wide but the screen is 360px, so users must scroll sideways",
        contentWidth: 640,
        screenWidth: 360,
      },
    ]);
  });

  it("records unreadable text masked and without duplicates", () => {
    const v = new VisualFindings();
    const hidden = [
      { text: "Code SECRET123", reason: "contrast" as const, ratio: 1 },
      { text: "Checkout", reason: "covered" as const },
    ];
    const clean = (t: string) => t.replace("SECRET123", "[secret]");
    v.recordHidden("https://shop.test/cart", hidden, clean);
    v.recordHidden("https://shop.test/cart#top", hidden, clean);
    assert.deepEqual(v.all(), [
      {
        kind: "low_contrast",
        path: "/cart",
        message:
          'On /cart users can\'t read the text "Code [secret]": its color is almost the same as its background (contrast 1.0:1)',
        text: "Code [secret]",
        contrast: 1,
      },
      {
        kind: "covered_text",
        path: "/cart",
        message: 'On /cart the text "Checkout" is covered by another element',
        text: "Checkout",
      },
    ]);
  });

  it("at most 10 findings per run", () => {
    const v = new VisualFindings();
    for (let i = 0; i < 15; i++) {
      v.recordHidden(`https://shop.test/p${i}`, [{ text: "x", reason: "covered" }], (t) => t);
    }
    assert.equal(v.all().length, 10);
  });
});
