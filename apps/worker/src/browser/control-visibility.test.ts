import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { type Browser, chromium, type Page } from "playwright";
import { diagnoseControl } from "./control-visibility";

let browser: Browser;
let page: Page;

before(async () => {
  browser = await chromium.launch();
  page = await browser.newPage({ viewport: { width: 360, height: 700 } });
});
after(() => browser.close());

const load = (body: string) =>
  page.setContent(`<!doctype html><html><body style="margin:0">${body}</body></html>`);

type Role = Parameters<Page["getByRole"]>[0];

/** Really tries the action (as in the loop) and measures it with the error message. */
async function clickAndDiagnose(role: Role, name: string) {
  let message = "";
  try {
    await page.getByRole(role, { name }).first().click({ timeout: 1_500 });
    return { clicked: true, problem: null };
  } catch (err) {
    message = err instanceof Error ? err.message : String(err);
  }
  return { clicked: false, problem: await diagnoseControl(page, role, name, message) };
}

describe("diagnoseControl", () => {
  it("a link hidden with display:none on a phone: hidden", async () => {
    await load(`<style>@media (max-width:600px){a[href="checkout"]{display:none}}</style>
      <p>Total: $83.90</p><a href="checkout">Go to checkout</a>`);
    const r = await clickAndDiagnose("link", "Checkout");
    assert.equal(r.clicked, false);
    assert.deepEqual(r.problem, { reason: "hidden", detail: "display: none" });
  });

  it("a hidden parent, visibility:hidden and zero-size controls: hidden", async () => {
    await load(`<div style="display:none"><button>Pay</button></div>`);
    assert.deepEqual((await clickAndDiagnose("button", "Pay")).problem, {
      reason: "hidden",
      detail: "display: none on a parent element",
    });
    await load(`<button style="visibility:hidden">Pay</button>`);
    assert.deepEqual((await clickAndDiagnose("button", "Pay")).problem, {
      reason: "hidden",
      detail: "visibility: hidden",
    }); // A zero-size control stays in the accessibility tree; Playwright says "not visible"
    await load(`<button style="width:0;height:0;padding:0;border:0;overflow:hidden">Pay</button>`);
    assert.deepEqual((await clickAndDiagnose("button", "Pay")).problem, {
      reason: "hidden",
      detail: "zero size",
    });
  });

  it("a button under another element: covered, with the element on top", async () => {
    await load(`<button style="position:absolute;top:20px;left:20px">Place order</button>
      <div class="cookie-bar" style="position:absolute;top:0;left:0;width:360px;height:120px;background:#eee">Cookies</div>`);
    const r = await clickAndDiagnose("button", "Place order");
    assert.equal(r.problem?.reason, "covered");
    assert.match(r.problem?.detail ?? "", /^covered by <div class="cookie-bar"/);
  });

  it("an off-screen button that can't be scrolled to: outside_viewport", async () => {
    // A fixed-position element doesn't come into view by scrolling (an overflow:hidden box scrolls programmatically)
    await load(`<button style="position:fixed;left:600px;top:10px">Checkout</button>`);
    assert.equal(
      (await clickAndDiagnose("button", "Checkout")).problem?.reason,
      "outside_viewport",
    );
  });

  it("a disabled button: disabled", async () => {
    await load(`<button disabled>Checkout</button>`);
    assert.deepEqual((await clickAndDiagnose("button", "Checkout")).problem, {
      reason: "disabled",
      detail: "disabled",
    });
  });

  it("a control not on the page at all (the name may be wrong) isn't a finding", async () => {
    await load(`<a href="checkout">Go to checkout</a>`);
    assert.deepEqual(await clickAndDiagnose("link", "Pay now"), { clicked: false, problem: null });
  });

  it("a visible control that's only aria-hidden isn't a finding (the user sees it)", async () => {
    await load(`<a href="checkout" aria-hidden="true">Go to checkout</a>`);
    assert.equal((await clickAndDiagnose("link", "Checkout")).problem, null);
  });

  it("a control with a visible copy is clicked, no measurement needed", async () => {
    await load(`<a href="#a" style="display:none">Checkout</a><a href="#b">Checkout</a>`);
    assert.equal((await clickAndDiagnose("link", "Checkout")).clicked, true);
  });
});
