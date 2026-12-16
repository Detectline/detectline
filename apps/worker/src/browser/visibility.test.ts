import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { type Browser, chromium, type Page } from "playwright";
import { brokenImagesLine, findBrokenImages, findHiddenTexts, visibilityLine } from "./visibility";

let browser: Browser;
let page: Page;

before(async () => {
  browser = await chromium.launch();
  page = await browser.newPage({ viewport: { width: 1000, height: 800 } });
});
after(() => browser.close());

const load = (body: string) =>
  page.setContent(
    `<!doctype html><html><body style="font-family:sans-serif">${body}</body></html>`,
  );

describe("findHiddenTexts", () => {
  it("finds a total in white on white, doesn't flag normal text", async () => {
    await load(`<p>Subtotal: $65.00</p><p style="color:#fff"><strong>Total: $83.90</strong></p>`);
    const hidden = await findHiddenTexts(page);
    assert.deepEqual(hidden, [{ text: "Total: $83.90", reason: "contrast", ratio: 1 }]);
    assert.match(
      visibilityLine(hidden),
      /^Visibility: users can't read these texts: "Total: \$83\.90" \(text color almost the same as its background, contrast 1\.0:1\)\n$/,
    );
  });

  it("light text on a dark background and gray hints aren't problems", async () => {
    await load(`<div style="background:#111;color:#eee;padding:8px">Dark mode total $10</div>
      <p style="color:#999">Prices exclude VAT</p>
      <div style="background:linear-gradient(#fff,#fff);color:#fff">Hero on a gradient</div>
      <span style="position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)">Screen reader only</span>
      <p style="display:none">Hidden</p>`);
    assert.deepEqual(await findHiddenTexts(page), []);
  });

  it("finds text covered by an in-flow banner, doesn't count a fixed header", async () => {
    await load(`<header style="position:fixed;top:0;left:0;right:0;height:60px;background:#fff">Menu</header>
      <p style="margin-top:20px">Under the header</p>
      <div style="position:relative;margin-top:80px"><p>Total: $59.90</p>
      <div style="position:absolute;inset:0;background:#f2c230">Winter sale</div></div>`);
    const hidden = await findHiddenTexts(page);
    assert.deepEqual(hidden, [{ text: "Total: $59.90", reason: "covered" }]);
  });

  it("a semi-transparent text color is blended with the background", async () => {
    await load(
      `<div style="background:#000"><p style="color:rgba(255,255,255,0.05)">Faint</p></div>`,
    );
    const hidden = await findHiddenTexts(page);
    assert.equal(hidden[0]?.reason, "contrast");
  });
});

describe("findBrokenImages", () => {
  it("writes the site's failed images to the line; doesn't count loaded ones or ones from other sites", async () => {
    const { createServer } = await import("node:http");
    const server = createServer((req, res) => {
      if (req.url === "/ok.png") {
        res.writeHead(200, { "content-type": "image/png" });
        res.end(
          Buffer.from(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGO4cWIFAATEAkl6d8BsAAAAAElFTkSuQmCC",
            "base64",
          ),
        );
        return;
      }
      if (req.url === "/") {
        res.writeHead(200, { "content-type": "text/html" });
        res.end(
          '<img src="/ok.png" width="20" height="20"><img src="/missing.png" width="20" height="20"><img src="http://127.0.0.2:1/x.png" width="20" height="20">',
        );
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    try {
      await page.goto(`http://127.0.0.1:${port}/`);
      await page.waitForLoadState("load");
      const broken = await findBrokenImages(page);
      assert.deepEqual(broken, ["/missing.png"]);
      assert.equal(
        brokenImagesLine(broken),
        "Images: these images on the page failed to load: /missing.png\n",
      );
      assert.equal(brokenImagesLine([]), "");
    } finally {
      server.close();
    }
  });
});
