/**
 * Accessibility findings: unlabeled controls in the accessibility tree count; controls with a name (visible
 * text, aria-label, alt, placeholder) don't. The last test opens the same page in real Chromium and verifies
 * the tree really looks like this.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { chromium } from "playwright";
import { AccessibilityFindings, countUnnamedControls } from "./accessibility-findings";

const VIEW = `URL: https://shop.test/cart?x=1
Title: Cart

- heading "Cart" [level=1]
- button "Add"
- button:
  - img
- button "Close": x
- link:
  - /url: /x
  - img
- link "Home":
  - /url: /y
- textbox
- textbox "Email"
- checkbox [checked]
- combobox:
  - option "A" [selected]
- text: button`;

describe("unlabeled controls", () => {
  it("counted per role; named ones and plain text don't count", () => {
    assert.deepEqual(Object.fromEntries(countUnnamedControls(VIEW)), {
      button: 1,
      link: 1,
      textbox: 1,
      checkbox: 1,
      combobox: 1,
    });
  });

  it("one finding per page + role; the highest count stays when the same page is seen again", () => {
    const a = new AccessibilityFindings();
    a.record("https://shop.test/cart?x=1", "- textbox");
    a.record("https://shop.test/cart", "- textbox\n- textbox\n- button");
    a.record("https://shop.test/cart#top", "- textbox");
    assert.deepEqual(a.all(), [
      {
        kind: "unnamed_control",
        path: "/cart",
        role: "textbox",
        count: 2,
        message: "On /cart 2 form fields have no accessible name",
      },
      {
        kind: "unnamed_control",
        path: "/cart",
        role: "button",
        count: 1,
        message: "On /cart a button has no accessible name",
      },
    ]);
  });

  it("at most 5 findings per run", () => {
    const a = new AccessibilityFindings();
    for (let i = 0; i < 8; i++) a.record(`https://shop.test/p${i}`, "- button");
    assert.equal(a.all().length, 5);
  });

  it("in a real Chromium tree: an icon button, an image link and an unlabeled field are found", async () => {
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      await page.setContent(`<h1>Cart</h1>
        <button>Add</button>
        <button><svg width="10" height="10"></svg></button>
        <button aria-label="Close">x</button>
        <a href="/x"><img src="data:image/png;base64,iVBORw0KGgo="></a>
        <a href="/y"><img alt="Home" src="data:image/png;base64,iVBORw0KGgo="></a>
        <input name="q">
        <input placeholder="Email">
        <label>Name <input></label>
        <input type="hidden" name="h">
        <button style="display:none"></button>`);
      const tree = await page.locator("body").ariaSnapshot();
      assert.deepEqual(Object.fromEntries(countUnnamedControls(tree)), {
        button: 1,
        link: 1,
        textbox: 1,
      });
    } finally {
      await browser.close();
    }
  });
});
