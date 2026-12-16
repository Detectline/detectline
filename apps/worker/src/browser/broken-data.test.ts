/** Broken data measurement: real bugs are found, ordinary text isn't (Chromium and WebKit). */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { chromium, webkit, type Browser, type Page } from "playwright";
import { classifyBrokenData, findBrokenData } from "./broken-data";

const BROKEN: Record<string, string[]> = {
  number: [
    "NaN TL",
    "NaN",
    "$NaN",
    "₺NaN",
    "%NaN",
    "NaN%",
    "Total: NaN",
    "Toplam: NaN TL",
    "-NaN €",
    "NaN/NaN/NaN",
    "NaN / 5",
    "Infinity TL",
    "$Infinity",
  ],
  empty: [
    "undefined",
    "null",
    "Hello undefined",
    "Hello, undefined!",
    "Merhaba null",
    "Hoş geldin undefined undefined",
    "undefined x 2",
    "Name: undefined",
    "undefined undefined",
    "3 of undefined",
    "null TL",
  ],
  object: ["[object Object]", "Adres: [object Object], İstanbul", "[object Promise]"],
  invalid_date: ["Invalid Date", "Ordered on Invalid Date", "Teslim: Invalid Date"],
  template: ["{{user.name}}", "Hello {{ name }}", "Price: ${price}", "{{ t('cart.title') }}"],
  encoding: ["TeÅŸekkÃ¼rler", "SipariÅŸ", "Ä°stanbul", "caf�", "Itâ€™s here", "Â£10"],
};

const CLEAN = [
  "Nana's bakery",
  "The order was annulled",
  "Nullable types",
  "Infinity Pool Hotel",
  "Infinity",
  "To infinity and beyond",
  "The result is undefined",
  "Behavior is undefined in this case",
  "null and void",
  "This contract is null",
  "Undefined",
  "NULL",
  "NaN stands for not a number",
  "Filter by: null values and more",
  "Please enter a date. Invalid Date format",
  "Invalid date",
  "{ not a template }",
  "Use {{}} here",
  "$5 {sale}",
  "São Paulo, Ação, NÃO",
  "Âge, Ârbol, Äpfel, Åland, Ångström",
  "Teşekkürler, İstanbul, ığüşöç",
  "undefinedValue",
  "not_null",
  "Total: 1.080,00 TL",
  "undefined ".repeat(20),
];

describe("classification", () => {
  for (const [kind, texts] of Object.entries(BROKEN)) {
    for (const text of texts) {
      it(`broken: ${text}`, () => assert.equal(classifyBrokenData({ text })?.kind, kind));
    }
  }
  for (const text of CLEAN) {
    it(`clean: ${text.slice(0, 50)}`, () => assert.equal(classifyBrokenData({ text }), null));
  }
  it("Invalid Date in a form message doesn't count", () => {
    assert.equal(classifyBrokenData({ text: "Invalid Date", message: true }), null);
  });
  it("doesn't hang on long text", () => {
    const started = Date.now();
    for (const text of [
      "{{".repeat(50_000),
      "NaN ".repeat(20_000),
      `${"a".repeat(50_000)} NaN`,
      "undefined,".repeat(10_000),
      "${".repeat(50_000),
    ]) {
      classifyBrokenData({ text });
      classifyBrokenData({ text: text.slice(0, 80) });
    }
    assert.ok(Date.now() - started < 1_000);
  });
});

for (const [name, type] of Object.entries({ chromium, webkit })) {
  describe(`page (${name})`, { timeout: 60_000 }, () => {
    let browser: Browser;
    let page: Page;
    before(async () => {
      browser = await type.launch();
      page = await browser.newPage();
    });
    after(() => browser.close());
    const tokens = async (html: string) => {
      await page.setContent(`<!doctype html><meta charset="utf-8"><body>${html}</body>`);
      return (await findBrokenData(page)).map((f) => f.token);
    };

    it("visible broken values, a split element and shadow DOM", async () => {
      assert.deepEqual(await tokens("<p>Total: NaN TL</p><p>Hello undefined</p>"), [
        "NaN",
        "undefined",
      ]);
      assert.deepEqual(await tokens("<p>₺<b>NaN</b></p>"), ["NaN"]);
      assert.deepEqual(await tokens("<p>Hi <b>undefined</b>!</p>"), ["undefined"]);
      assert.deepEqual(
        await tokens(
          "<div id=h></div><script>h.attachShadow({mode:'open'}).innerHTML='<p>NaN TL</p>'</script>",
        ),
        ["NaN"],
      );
    });

    it("invisible, typed and code text doesn't count", async () => {
      const t = "NaN TL";
      assert.deepEqual(
        await tokens(`
          <p style="display:none">${t}</p><p style="visibility:hidden">${t}</p>
          <div style="opacity:0"><p>${t}</p></div>
          <input value="${t}"><textarea>${t}</textarea><select><option>${t}</select>
          <div contenteditable>${t}</div><script>/* ${t} */</script><template>${t}</template>
          <iframe srcdoc="${t}"></iframe>`),
        [],
      );
      assert.deepEqual(await tokens("<code>undefined</code><pre>NaN</pre>"), []);
      assert.deepEqual(await tokens("<p>Returns: undefined</p><code>x === undefined</code>"), []);
    });

    it("a form validation message doesn't count", async () => {
      assert.deepEqual(await tokens("<form><span>Invalid Date</span></form>"), []);
      assert.deepEqual(await tokens("<p role=alert>Invalid Date</p>"), []);
      assert.deepEqual(await tokens("<p>Invalid Date</p>"), ["Invalid Date"]);
    });

    it("a template flashing at opening doesn't count", async () => {
      assert.deepEqual(
        await tokens(
          "<p id=x>{{ name }}</p><script>setTimeout(()=>{x.textContent='Ali'},100)</script>",
        ),
        [],
      );
    });

    it("a stuck page doesn't hold the run, a closing page doesn't throw", async () => {
      const p = await browser.newPage();
      await p.setContent("<p>NaN TL</p>");
      const hang = p.evaluate(
        "setTimeout(() => { const e = Date.now() + 4000; while (Date.now() < e); })",
      );
      await hang;
      const started = Date.now();
      assert.deepEqual(await findBrokenData(p), []);
      assert.ok(Date.now() - started < 2_000);
      await p.close();
      assert.deepEqual(await findBrokenData(p), []);
    });

    it("fast on a big page", async () => {
      await page.setContent("<p>Product 1.080,00 TL</p>".repeat(10_000));
      const started = Date.now();
      await findBrokenData(page);
      assert.ok(Date.now() - started < 900, `${Date.now() - started} ms`);
    });
  });
}
