import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { chromium, type Browser, type Page } from "playwright";
import { findLabelledAmountRow } from "./tools";

let browser: Browser;
let page: Page;

before(async () => {
  browser = await chromium.launch();
  page = await browser.newPage();
});
after(async () => browser.close());

const rowFor = async (html: string, label: string) => {
  await page.setContent(html);
  return page.evaluate(findLabelledAmountRow, label);
};

describe("check_amount row finding", () => {
  const CART = `<table><thead><tr><th>Product</th><th>Price</th><th>Line total</th></tr></thead>
    <tbody><tr><td>Linen shirt</td><td>$45.00</td><td>$45.00</td></tr></tbody></table>
    <div><p>Subtotal: $45.00</p><p>Discount (TEST10): -$4.50</p><p>VAT (20%): $8.10</p>
    <p>Shipping: $5.90</p><p><strong>Total: $54.50</strong></p></div>`;

  it("'Total' finds the total row instead of 'Line total' in the table header", async () => {
    assert.equal(await rowFor(CART, "Total"), "Total: $54.50");
  });

  it("'Total' doesn't match inside 'Subtotal'; 'Subtotal' finds its own row", async () => {
    assert.equal(await rowFor(CART, "Subtotal"), "Subtotal: $45.00");
  });

  it("climbs to the row if the label and amount are in separate cells", async () => {
    const html = `<table><tr><td>Ara toplam</td><td>1.000,00 TL</td></tr>
      <tr><td>İndirim (TEST10)</td><td>-100,00 TL</td></tr><tr><td>Genel toplam</td><td>1.080,00 TL</td></tr></table>`;
    assert.match((await rowFor(html, "İndirim"))!, /İndirim \(TEST10\)\s+-100,00 TL/);
    assert.match((await rowFor(html, "Genel toplam"))!, /Genel toplam\s+1\.080,00 TL/);
  });

  it("asked for 'Line total' it finds the table row", async () => {
    assert.match((await rowFor(CART, "Line total"))!, /Line total/);
  });

  it("null without the label", async () => {
    assert.equal(await rowFor(CART, "Installment"), null);
  });
});
