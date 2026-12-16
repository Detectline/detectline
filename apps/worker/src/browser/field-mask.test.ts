/**
 * The sensitive field mask on hard pages: two different values are typed into the same field; if the
 * screenshots are identical the value isn't visible. What the video sees is the unmasked screenshot of
 * the recording session. Real Chromium and WebKit.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import type { Page } from "playwright";

process.env.ALLOW_PRIVATE_TARGETS = "true";
const { captureMaskedScreenshot, openSession } = await import("./session");
const { DEVICE_PROFILES } = await import("./devices");
const { findHiddenTexts } = await import("./visibility");
const { watchPageProblems } = await import("./page-problems");

interface Case {
  name: string;
  html: string;
  csp?: string;
  /** The field is inside an iframe. */
  frame?: boolean;
  /** Selector; null: the field is already focused (closed shadow DOM can't be reached from outside). */
  target?: string | null;
  /** Runs in the page after the value is typed. */
  after?: string;
  /** Only expected in screenshots (a known limit in videos). */
  screenshotOnly?: boolean;
}

const VISIBLE =
  "color:#000!important;-webkit-text-fill-color:#000!important;background:#fff!important";
const CASES: Case[] = [
  { name: "şifre", html: `<input id=f type=password>` },
  {
    name: "şifreyi göster, adsız alan",
    html: `<label>Password <input id=f type=password></label>`,
    after: "f.type = 'text'",
  },
  {
    name: "şifreyi göster, alan yenisiyle değişir",
    html: `<div id=box><input id=f type=password></div>`,
    after: "const n = document.createElement('input'); n.value = f.value; f.replaceWith(n)",
  },
  { name: "label", html: `<label>Card number <input id=f></label>` },
  { name: "id", html: `<input id=cardNumber>`, target: "#cardNumber" },
  { name: "placeholder", html: `<input id=f placeholder="Card number">` },
  { name: "aria-label", html: `<input id=f aria-label="CVC">` },
  {
    name: "aria-labelledby",
    html: `<span id=l>Kart numarası</span><input id=f aria-labelledby=l>`,
  },
  { name: "Türkçe etiket", html: `<label for=f>Güvenlik kodu</label><input id=f>` },
  { name: "doğrulama kodu", html: `<label>Verification code <input id=f type=tel></label>` },
  { name: "textarea", html: `<textarea id=f aria-label="Secret"></textarea>` },
  {
    name: "contenteditable",
    html: `<div id=f contenteditable role=textbox aria-label="Card number" style="height:20px"></div>`,
  },
  {
    name: "açık shadow DOM",
    html: `<x-f id=h></x-f><script>h.attachShadow({mode:'open'}).innerHTML='<input id=f name=password>'</script>`,
  },
  {
    name: "kapalı shadow DOM",
    html: `<x-f id=h></x-f><script>const s=h.attachShadow({mode:'closed'});s.innerHTML='<input name=cardNumber>';s.querySelector('input').focus()</script>`,
    target: null,
  },
  {
    name: "bildirimsel shadow DOM",
    html: `<x-f><template shadowrootmode=open><input id=f name=cvc></template></x-f>`,
  },
  { name: "aynı köken iframe", html: `<iframe id=i src="/inner"></iframe>`, frame: true },
  {
    name: "srcdoc iframe",
    html: `<iframe id=i srcdoc='<input id=f aria-label=CVC>'></iframe>`,
    frame: true,
  },
  {
    name: "document.write iframe",
    html: `<iframe id=i></iframe><script>i.contentDocument.write('<input id=f aria-label=CVC>');i.contentDocument.close()</script>`,
    frame: true,
  },
  {
    name: "script'e kapalı sandbox iframe",
    html: `<iframe id=i sandbox srcdoc='<input id=f aria-label=CVC>'></iframe>`,
    frame: true,
    screenshotOnly: true,
  },
  {
    name: "CSP forbidding styles",
    html: `<input id=f name=cardNumber>`,
    csp: "style-src 'self'",
  },
  {
    name: "the site's !important style",
    html: `<style>#f#f{${VISIBLE}}</style><input id=f name=cardNumber>`,
  },
  { name: "satır içi !important stil", html: `<input id=f name=cardNumber style="${VISIBLE}">` },
  {
    name: "the site rewrites the style later",
    html: `<input id=f name=cardNumber>`,
    after: `f.setAttribute('style', '${VISIBLE}')`,
  },
  {
    name: "gölge, kenar çizgisi ve geçiş",
    html: `<style>#f#f{text-shadow:0 0 #f00!important;-webkit-text-stroke:1px red;transition:all 5s}</style><input id=f name=cardNumber>`,
  },
  {
    name: "adoptedStyleSheets",
    html: `<input id=f name=cardNumber><script>const c=new CSSStyleSheet();c.replaceSync('#f#f{${VISIBLE}}');document.adoptedStyleSheets=[c]</script>`,
  },
  {
    name: "kart önizlemesi",
    html: `<input id=f name=cardNumber oninput="o.textContent=this.value"><p id=o></p>`,
  },
  {
    name: "parçalara bölünmüş kart önizlemesi",
    html: `<input id=f name=cardNumber oninput="o.innerHTML=this.value.match(/.{1,4}/g).map(x=>'<b style=color:red>'+x+'</b>').join(' ')"><p id=o></p>`,
  },
  {
    name: "SVG kart önizlemesi",
    html: `<input id=f name=cardNumber oninput="o.textContent=this.value"><svg width=300 height=40><text id=o y=20></text></svg>`,
  },
  {
    name: "sonradan ekranda görünen şifre",
    html: `<input id=f type=password><p id=o></p>`,
    after: "const v = f.value; f.value = ''; o.textContent = 'Your password: ' + v",
  },
  {
    name: "a field that gets its name later",
    html: `<input id=f><script>setTimeout(() => f.name = 'cardNumber', 50)</script>`,
  },
  {
    name: "document.open ile değişen sayfa",
    html: `<script>setTimeout(() => {document.open();document.write('<input id=f aria-label=CVC>');document.close()}, 50)</script>`,
  },
];
const A = "5528790000000008";
const B = "4111322233339056";

let server: Server;
let base: string;
before(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    const c = CASES[Number(url.pathname.slice(1))];
    const body = url.pathname === "/inner" ? "<input id=f aria-label=CVC>" : (c?.html ?? "");
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      ...(c?.csp && url.pathname !== "/inner" ? { "content-security-policy": c.csp } : {}),
    });
    res.end(`<!doctype html><body>${body}`);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => new Promise<void>((r) => server.close(() => r())));

async function type(page: Page, i: number, value: string): Promise<void> {
  const c = CASES[i]!;
  await page.goto(`${base}/${i}`);
  await page.waitForTimeout(150);
  if (c.target !== null) {
    await (c.frame ? page.frameLocator("#i") : page).locator(c.target ?? "#f").click();
  }
  await page.keyboard.type(value);
  if (c.after) await page.evaluate(`{ ${c.after} }`);
  await page.waitForTimeout(80);
}

const iphone = Object.values(DEVICE_PROFILES).find((d) => d.browser === "webkit")!;
for (const device of [DEVICE_PROFILES.desktop, iphone]) {
  describe(`sensitive field mask (${device.browser})`, { timeout: 240_000 }, () => {
    let dir: string;
    let recorded: Awaited<ReturnType<typeof openSession>>;
    let plain: Awaited<ReturnType<typeof openSession>>;
    before(async () => {
      dir = await mkdtemp(path.join(os.tmpdir(), "dl-mask-test-"));
      recorded = await openSession(true, { device, recordVideoDir: dir });
      plain = await openSession(true, { device });
    });
    after(async () => {
      await recorded.close();
      await plain.close();
      await rm(dir, { recursive: true, force: true });
    });

    for (const [i, c] of CASES.entries()) {
      it(c.name, async () => {
        const shots: Buffer[] = [];
        const frames: Buffer[] = [];
        for (const value of [A, B]) {
          await type(plain.page, i, value);
          shots.push(await captureMaskedScreenshot(plain.page));
          if (c.screenshotOnly) continue;
          await type(recorded.page, i, value);
          frames.push(await recorded.page.screenshot());
        }
        assert.ok(shots[0]!.equals(shots[1]!), "the value is visible in the screenshot");
        if (!c.screenshotOnly) {
          assert.ok(frames[0]!.equals(frames[1]!), "the value is visible in the video");
        }
      });
    }

    it("ordinary fields and text stay visible", async () => {
      const { page } = plain;
      const problems = watchPageProblems(page, base);
      await page.goto(base);
      await page.setContent(`
        <label>Email <input id=email></label>
        <label>Country code <input id=country></label>
        <label>Coupon code <input id=coupon></label>
        <label>Name on card <input id=holder></label>
        <label>Password <input id=pw type=password></label>
        <input name=shippingCity id=city aria-label=City>
        <p id=title>Demo store in Ankara</p><p id=price>Total 4821,00</p>`);
      const fill = (id: string, v: string) => page.locator(`#${id}`).fill(v);
      await fill("email", "a@b.co");
      await fill("country", "+90");
      await fill("coupon", "SAVE10");
      await fill("holder", "Ada Lovelace");
      await fill("city", "Ankara");
      for (const pw of ["4821", "Dem"]) await fill("pw", pw);
      const masked = (id: string) =>
        page
          .locator(`#${id}`)
          .evaluate((el) => getComputedStyle(el).backgroundColor === "rgb(0, 0, 0)");
      for (const id of ["country", "coupon", "holder", "title", "price"]) {
        assert.equal(await masked(id), false, id);
      }
      assert.equal(await masked("pw"), true);
      // A filled email field is personal data: covered, but its value isn't searched for on the page
      assert.equal(await masked("email"), true);
      // The value and the accessibility tree don't change, the script throws no errors
      assert.equal(await page.locator("#pw").inputValue(), "Dem");
      assert.deepEqual(problems.all(), []);
    });

    it("covered text doesn't count as unreadable text, but as the site's own problem", async () => {
      const { page } = plain;
      await page.goto(base);
      await page.setContent(
        `<input id=f type=password oninput="o.textContent=this.value"><p id=o></p><p style="color:#fff">Total: $59.90</p>`,
      );
      await page.locator("#f").fill("Hunter2-secret");
      assert.deepEqual(
        (await findHiddenTexts(page)).map((h) => h.text),
        ["Total: $59.90"],
      );
    });

    it("popup: the page replacing the first blank document is masked too", async () => {
      const label = CASES.findIndex((c) => c.name === "label");
      for (const { page } of [plain, recorded]) {
        await page.goto(base);
        const [popup] = await Promise.all([
          page.waitForEvent("popup"),
          page.evaluate(`void window.open("/${label}", "_blank")`),
        ]);
        await popup.locator("#f").waitFor();
        const shots: Buffer[] = [];
        for (const value of [A, B]) {
          await popup.locator("#f").fill(value);
          // Taking a screenshot refreshes the mask: the video's version first, with an unmasked screenshot
          shots.push(await popup.screenshot(), await captureMaskedScreenshot(popup));
        }
        assert.ok(shots[0]!.equals(shots[2]!));
        assert.ok(shots[1]!.equals(shots[3]!));
        await popup.close();
      }
    });

    it("a page that keeps rewriting the style doesn't freeze", async () => {
      const { page } = plain;
      await page.goto(base);
      await page.setContent(`<input id=f type=password><script>
        new MutationObserver(() => f.style.color !== 'red' && f.style.setProperty('color', 'red')).observe(f, { attributes: true });
      </script>`);
      await page.locator("#f").fill("Hunter2-secret");
      assert.equal(await page.evaluate("1 + 1"), 2);
    });

    it("emails and phone numbers in text can't be read in videos and screenshots", async () => {
      const people = (email: string, mobile: string, intl: string) =>
        // Monospaced text: two values of the same length take the same box
        `<style>body{font-family:monospace}</style><table><tr><td>Ayşe</td><td>${email}</td><td>${mobile}</td></tr></table><p id=late></p><p>Call ${intl}</p>`;
      const shots: Buffer[] = [];
      const frames: Buffer[] = [];
      for (const [email, mobile, intl, late] of [
        ["ayse.kaya@gmail.com", "0532 123 45 67", "+90 (212) 555 01 23", "can@firma.com.tr"],
        ["mert.ozen@yandex.ru", "0545 987 65 43", "+90 (216) 444 98 76", "eda@ornek.org.tr"],
      ] as const) {
        for (const page of [plain.page, recorded.page]) {
          await page.goto(base);
          await page.setContent(people(email, mobile, intl));
          // Text arriving later (e.g. when a table row loads) is covered too
          await page.locator("#late").evaluate((el, v) => (el.textContent = v), late);
          await page.waitForTimeout(80);
        }
        shots.push(await captureMaskedScreenshot(plain.page));
        frames.push(await recorded.page.screenshot());
      }
      assert.ok(shots[0]!.equals(shots[1]!), "personal data is visible in the screenshot");
      assert.ok(frames[0]!.equals(frames[1]!), "personal data is visible in the video");
      // The text and the accessibility tree don't change
      assert.equal(await plain.page.locator("td").nth(1).textContent(), "mert.ozen@yandex.ru");
    });

    it("filled email and phone fields can't be read in videos and screenshots", async () => {
      const profile = (email: string, phone: string, contact: string, note: string) =>
        // Monospaced text: two values of the same length take the same box
        `<style>body{font-family:monospace}input,textarea{font:inherit;width:320px}</style>
        <form>
          <label>Name <input id=name value="Ayşe Kaya"></label>
          <label>E-posta <input id=email type=email value="${email}"></label>
          <label>Telefon <input id=phone type=tel value="${phone}"></label>
          <label>İletişim <input id=contact autocomplete=off value="${contact}"></label>
          <label>Not <textarea id=note>${note}</textarea></label>
          <label>Yedek e-posta <input id=empty type=email></label>
        </form>`;
      const shots: Buffer[] = [];
      const frames: Buffer[] = [];
      for (const [email, phone, contact, note] of [
        ["ayse.kaya@gmail.com", "0532 123 45 67", "+90 (212) 555 01 23", "Bana ali@firma.com yaz"],
        ["mert.ozen@yandex.ru", "0545 987 65 43", "+90 (216) 444 98 76", "Bana eda@ornek.org yaz"],
      ] as const) {
        for (const page of [plain.page, recorded.page]) {
          await page.goto(base);
          await page.setContent(profile(email, phone, contact, note));
          await page.waitForTimeout(80);
        }
        shots.push(await captureMaskedScreenshot(plain.page));
        frames.push(await recorded.page.screenshot());
      }
      assert.ok(shots[0]!.equals(shots[1]!), "personal data is visible in the screenshot");
      assert.ok(frames[0]!.equals(frames[1]!), "personal data is visible in the video");
      const masked = (id: string) =>
        plain.page
          .locator(`#${id}`)
          .evaluate((el) => getComputedStyle(el).backgroundColor === "rgb(0, 0, 0)");
      // The name and the empty field stay visible; values and the accessibility tree don't change
      assert.equal(await masked("name"), false);
      assert.equal(await masked("empty"), false);
      assert.equal(await plain.page.locator("#email").inputValue(), "mert.ozen@yandex.ru");
    });

    it("a phone field filled later is covered too, ordinary numbers stay visible", async () => {
      const { page } = plain;
      await page.goto(base);
      await page.setContent(`<input id=mobile name=mobile><input id=qty name=quantity>
        <input id=order name=order><input id=zip name=zip>`);
      // The site's script writes the value later (e.g. when the profile loads)
      // Plain text: tsx adds __name to inner functions, which doesn't exist in the browser
      await page.evaluate(
        `mobile.value = "0532 123 45 67"; qty.value = "12"; order.value = "100234567890"; zip.value = "06510"`,
      );
      await captureMaskedScreenshot(page);
      const masked = (id: string) =>
        page
          .locator(`#${id}`)
          .evaluate((el) => getComputedStyle(el).backgroundColor === "rgb(0, 0, 0)");
      assert.equal(await masked("mobile"), true);
      for (const id of ["qty", "order", "zip"]) assert.equal(await masked(id), false, id);
    });

    it("prices, order numbers, dates and postal codes aren't covered", async () => {
      const { page } = plain;
      await page.goto(base);
      await page.setContent(`<p>Total 4.821,00 TL</p><p>Order #100234567890</p>
        <p>Delivered 2026-11-27</p><p>Ankara 06510</p><p>SKU 5321234567</p>
        <p>Mail ayse@ornek.com or call 0532 123 45 67, +44 20 7946 0958</p>`);
      await captureMaskedScreenshot(page);
      const masked = await page.evaluate(() =>
        Array.from(
          (CSS as unknown as { highlights: Map<string, Iterable<Range>> }).highlights.get(
            "detectline-pii",
          ) ?? [],
          (r) => r.toString(),
        ),
      );
      assert.deepEqual(masked.sort(), ["+44 20 7946 0958", "0532 123 45 67", "ayse@ornek.com"]);
    });

    it("an iframe where the mask can't be installed is covered entirely", async () => {
      const { page } = plain;
      await page.goto(base);
      await page.setContent(`<iframe id=i srcdoc="<p id=p>x</p>" width=200 height=100></iframe>`);
      const inner = page.frameLocator("#i").locator("#p");
      const frame = page.frames()[1]!;
      frame.evaluate = () => Promise.reject(new Error("not working"));
      await inner.evaluate((el) => (el.textContent = "AAAA"));
      const a = await captureMaskedScreenshot(page);
      await inner.evaluate((el) => (el.textContent = "BBBB"));
      assert.ok(a.equals(await captureMaskedScreenshot(page)));
    });
  });
}
