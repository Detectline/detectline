/**
 * Are the helpers embedded in the repro file the same as the agent's tools?
 *
 * The helpers (packages/shared/src/repro-helpers.ts) are copies of functions in the worker. If one changes
 * and the other doesn't, the file says "failed" where Detectline said "passed". This test compares the two
 * on hundreds of inputs and in real Chromium.
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { chromium, type Browser } from "playwright";
import { REPRO_DEVICE_CONTEXTS, REPRO_HELPERS_SOURCE, RunDevice } from "@detectline/shared";
import {
  amountsOnPage,
  findLabelledAmountRow,
  numbersIn,
  textMatchesAssertion,
} from "../agent/tools";
import { SAMPLE_FILE_KINDS, sampleFile } from "../agent/upload";
import { DEVICE_PROFILES } from "../browser/devices";

interface Helpers {
  dlTextMatchesAssertion: (page: string, expected: string) => boolean;
  dlNumbersIn: (text: string) => number[];
  dlAmountsOnPage: (text: string) => string[];
  dlFindLabelledAmountRow: (needle: string) => string | null;
  dlSampleFile: (kind: string) => { name: string; mimeType: string; buffer: Buffer };
}

/** The embedded source is run as in the generated file; its functions are taken out. */
function loadHelpers(): Helpers {
  const factory = new Function(
    "Buffer",
    "process",
    `${REPRO_HELPERS_SOURCE}
return { dlTextMatchesAssertion, dlNumbersIn, dlAmountsOnPage, dlFindLabelledAmountRow, dlSampleFile };`,
  ) as (b: typeof Buffer, p: typeof process) => Helpers;
  return factory(Buffer, process);
}

const NBSP = String.fromCharCode(0xa0);

/** Deterministic pseudo-random (the same inputs on every run). */
function rng(seed: number) {
  let s = seed;
  return () => {
    s = (s * 1103515245 + 12345) % 2 ** 31;
    return s / 2 ** 31;
  };
}

const AMOUNTS = [
  "1.080,00 TL",
  "1080 TL",
  "1,080.00",
  "1080",
  "1.080",
  "180 TL",
  "80 TL",
  "80,00 ₺",
  "₺80",
  "$59.90",
  "$59.90.",
  "59.901",
  "159.90",
  "1.000,50",
  "1000,5",
  "-100,00 TL",
  "−100,00 TL",
  "0,00",
  `1${NBSP}080,00${NBSP}TL`,
  "12.345.678,90",
  "€ 1 080,00",
  "%20",
  "20%",
];
const WORDS = [
  "Toplam",
  "Ara toplam",
  "KDV",
  "Kargo",
  "İndirim",
  "Grand total",
  "Total:",
  "Subtotal",
  "Sepet boş",
  "SEPET",
  "ışık",
  "IŞIK",
  "Order received",
  "We charged",
  "VAT included,",
];

function corpus(): Array<[string, string]> {
  const next = rng(42);
  const pick = <T>(arr: T[]) => arr[Math.floor(next() * arr.length)]!;
  const pairs: Array<[string, string]> = [];
  for (let i = 0; i < 600; i++) {
    const page = Array.from({ length: 1 + Math.floor(next() * 6) }, () =>
      next() < 0.5 ? `${pick(WORDS)} ${pick(AMOUNTS)}` : pick(WORDS),
    ).join(next() < 0.5 ? "\n" : "  ");
    const expected =
      next() < 0.6 ? pick(AMOUNTS) : next() < 0.5 ? `${pick(WORDS)} ${pick(AMOUNTS)}` : pick(WORDS);
    pairs.push([page, expected]);
  }
  // Known edge cases
  pairs.push(["Kargo 180 TL", "80 TL"], ["We charged $59.90.", "$59.90"], ["", ""], ["a", ""]);
  return pairs;
}

describe("embedded helpers = the agent's tools", () => {
  const h = loadHelpers();

  it("text assertions, amount parsing and amounts on the page match on hundreds of inputs", () => {
    for (const [page, expected] of corpus()) {
      assert.equal(
        h.dlTextMatchesAssertion(page, expected),
        textMatchesAssertion(page, expected),
        `assert_text farklı: sayfa=${JSON.stringify(page)} beklenen=${JSON.stringify(expected)}`,
      );
      assert.deepEqual(h.dlNumbersIn(page), numbersIn(page), `numbersIn farklı: ${page}`);
      assert.deepEqual(h.dlAmountsOnPage(page), amountsOnPage(page), `amountsOnPage: ${page}`);
    }
  });

  it("sample files (name, type, content) match", () => {
    for (const kind of SAMPLE_FILE_KINDS) {
      const ours = h.dlSampleFile(kind);
      const worker = sampleFile(kind);
      assert.equal(ours.name, worker.name);
      assert.equal(ours.mimeType, worker.mimeType);
      assert.ok(ours.buffer.equals(worker.buffer), `${kind} içeriği farklı`);
    }
  });

  it("device profiles match the worker's (Playwright's list)", () => {
    for (const id of RunDevice.options) {
      assert.deepEqual(
        JSON.parse(JSON.stringify(REPRO_DEVICE_CONTEXTS[id])),
        JSON.parse(JSON.stringify(DEVICE_PROFILES[id].context)),
        id,
      );
    }
  });
});

describe("the labeled amount row is found the same in the browser", { timeout: 60_000 }, () => {
  let browser: Browser;
  before(async () => {
    browser = await chromium.launch({ headless: true });
  });
  after(() => browser.close());

  const PAGES = [
    `<table><tr><th>Ürün</th><th>Line total</th></tr><tr><td>Gömlek</td><td>540,00 TL</td></tr></table>
     <div>Subtotal: $50.00</div><div>Total: $54.50</div><p>Total savings $4</p>`,
    `<dl><dt>Ara toplam</dt><dd>1.000,00 TL</dd><dt>KDV (%20)</dt><dd>180,00 TL</dd>
     <dt>Genel toplam</dt><dd>1.080,00 TL</dd></dl>`,
    `<ul><li>• KDV: 200,00 ₺</li><li>Kargo ücretsiz</li><li>Toplam KDV dahil 1.200 TL</li></ul>`,
    `<div><span>Discount</span><span>-10.00</span></div><section><h2>Order total</h2><b>99.90 USD</b></section>`,
    `<p>No amounts here, just Total words.</p>`,
  ];
  const LABELS = [
    "Total",
    "Subtotal",
    "Line total",
    "KDV",
    "Ara toplam",
    "Genel toplam",
    "Toplam",
    "Discount",
    "Order total",
    "Kargo",
    "Missing",
  ];

  it("the same row as the worker's function on every page and label", async () => {
    const h = loadHelpers();
    const page = await browser.newPage();
    try {
      for (const html of PAGES) {
        await page.setContent(`<!doctype html><body>${html}</body>`);
        for (const label of LABELS) {
          assert.equal(
            await page.evaluate(h.dlFindLabelledAmountRow, label),
            await page.evaluate(findLabelledAmountRow, label),
            `${label} @ ${html.slice(0, 40)}`,
          );
        }
      }
    } finally {
      await page.close();
    }
  });
});
