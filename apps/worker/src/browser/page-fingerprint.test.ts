import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { chromium, type Browser } from "playwright";
import { FINGERPRINT_COLS, FINGERPRINT_ROWS, visualDiff } from "@detectline/shared";
import { decodePng, pageFingerprint } from "./page-fingerprint";

describe("page fingerprint and visual diff", () => {
  let browser: Browser;
  before(async () => {
    browser = await chromium.launch();
  });
  after(async () => {
    await browser?.close();
  });

  const shot = async (html: string, viewport = { width: 800, height: 600 }) => {
    const page = await browser.newPage({ viewport });
    await page.setContent(html);
    const png = await page.screenshot({ type: "png" });
    await page.close();
    return png;
  };

  it("Playwright's PNG is decoded; colors are correct", async () => {
    const png = await shot(`<body style="margin:0;background:rgb(10,200,30)"></body>`);
    const img = decodePng(png)!;
    assert.equal(img.width, 800);
    assert.equal(img.height, 600);
    const i = (300 * img.width + 400) * img.channels;
    assert.deepEqual([img.data[i], img.data[i + 1], img.data[i + 2]], [10, 200, 30]);
    assert.equal(decodePng(Buffer.from("not a png")), null);
  });

  it("same page 0, half-changed page ~0.5, a small text change below the threshold", async () => {
    const base = `<body style="margin:0;font:16px sans-serif"><div style="height:300px;background:#123"></div><div style="height:300px;background:#eee">Total $49.00</div></body>`;
    const a = pageFingerprint(await shot(base))!;
    const b = pageFingerprint(await shot(base))!;
    assert.equal(Buffer.from(a, "base64").length, FINGERPRINT_COLS * FINGERPRINT_ROWS);
    assert.equal(visualDiff(a, b), 0);
    const half = pageFingerprint(await shot(base.replace("#123", "#eee")))!;
    const d = visualDiff(a, half)!;
    assert.ok(d > 0.45 && d < 0.55, `half changed: ${d}`);
    const text = pageFingerprint(await shot(base.replace("$49.00", "$59.00")))!;
    assert.ok(visualDiff(a, text)! < 0.1, "a small text difference isn't a visual change");
    // A screen of a different size reduces to the same grid too
    const mobile = pageFingerprint(await shot(base, { width: 390, height: 600 }))!;
    assert.ok(visualDiff(a, mobile) !== null);
    assert.equal(visualDiff(a, "AAAA"), null);
  });
});
