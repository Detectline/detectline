/**
 * The look tool: screenshot size with real Chromium, scale selection, broken image detection and the
 * per-run limit.
 */
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { chromium, type Browser } from "playwright";
import { MAX_LOOKS_PER_RUN, findBrokenImages, pickScale, takeLook } from "./look";

let server: Server;
let origin: string;
let otherOrigin: string;
let browser: Browser;

const PAGE = (other: string) => `<!doctype html><title>Look</title>
<h1>Sepet</h1>
<img src="/missing.png" width="40" height="40" alt="kırık">
<img src="/missing.png?again=1" width="40" height="40" alt="aynı resim">
<img src="/hidden-missing.png" style="display:none" alt="gizli">
<img src="${other}/elsewhere.png" width="40" height="40" alt="başka site">
<img src="/ok.png" width="40" height="40" alt="sağlam">`;

// A 1x1 transparent PNG
const OK_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);

before(async () => {
  server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    if (path === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(PAGE(otherOrigin));
    } else if (path === "/ok.png") {
      res.writeHead(200, { "content-type": "image/png" });
      res.end(OK_PNG);
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  origin = `http://127.0.0.1:${port}`;
  // The same server, a different origin (localhost ≠ 127.0.0.1)
  otherOrigin = `http://localhost:${port}`;
  browser = await chromium.launch({ headless: true });
});

after(async () => {
  await browser.close();
  await new Promise<void>((r) => server.close(() => r()));
});

async function openPage(options: Parameters<Browser["newContext"]>[0]) {
  const context = await browser.newContext(options);
  const page = await context.newPage();
  await page.goto(`${origin}/`, { waitUntil: "load" });
  return { page, close: () => context.close() };
}

/** Width and height in the PNG header (IHDR). */
function pngSize(png: Buffer): [number, number] {
  return [png.readUInt32BE(16), png.readUInt32BE(20)];
}

describe("look", { timeout: 60_000 }, () => {
  it("takes the screenshot at screen size on desktop and writes the remaining allowance", async () => {
    const { page, close } = await openPage({ viewport: { width: 1280, height: 800 } });
    try {
      const counter = { used: 0 };
      const look = await takeLook(page, counter);
      assert.deepEqual(pngSize(look.png), [1280, 800]);
      assert.equal(look.width, 1280);
      assert.equal(look.height, 800);
      assert.match(look.sha256, /^[0-9a-f]{64}$/);
      assert.equal(counter.used, 1);
      assert.match(look.text, /1280x800/);
      assert.match(look.text, new RegExp(`${MAX_LOOKS_PER_RUN - 1} looks left`));
    } finally {
      await close();
    }
  });

  it("on a high-density screen picks real pixels if under the limit, page pixels if over", async () => {
    // 412x915 @2.625 → long edge ~2402 px: under the limit, real pixels
    const pixel = await openPage({
      viewport: { width: 412, height: 915 },
      deviceScaleFactor: 2.625,
      isMobile: true,
    });
    try {
      const pick = await pickScale(pixel.page);
      assert.equal(pick.scale, "device");
      const look = await takeLook(pixel.page, { used: 0 });
      assert.deepEqual(pngSize(look.png), [pick.width, pick.height]);
      assert.ok(Math.max(...pngSize(look.png)) <= 2576);
    } finally {
      await pixel.close();
    }

    // 427x876 @3 → long edge 2628 px: over the limit, falls back to page pixels
    const dense = await openPage({
      viewport: { width: 427, height: 876 },
      deviceScaleFactor: 3,
      isMobile: true,
    });
    try {
      const pick = await pickScale(dense.page);
      assert.equal(pick.scale, "css");
      const look = await takeLook(dense.page, { used: 0 });
      assert.deepEqual(pngSize(look.png), [427, 876]);
    } finally {
      await dense.close();
    }
  });

  it("only reports the site's own broken images visible on screen", async () => {
    const { page, close } = await openPage({ viewport: { width: 1280, height: 800 } });
    try {
      // The same path is written once; no hidden image, image from another site or intact image
      assert.deepEqual(await findBrokenImages(page), ["/missing.png"]);
      const look = await takeLook(page, { used: 0 });
      assert.match(look.text, /failed to load: \/missing\.png$/m);
    } finally {
      await close();
    }
  });

  it(`throws after ${MAX_LOOKS_PER_RUN} looks per run`, async () => {
    const { page, close } = await openPage({ viewport: { width: 640, height: 400 } });
    try {
      const counter = { used: MAX_LOOKS_PER_RUN - 1 };
      const last = await takeLook(page, counter);
      assert.match(last.text, /0 looks left/);
      await assert.rejects(takeLook(page, counter), /Look limit reached/);
      assert.equal(counter.used, MAX_LOOKS_PER_RUN);
    } finally {
      await close();
    }
  });
});
