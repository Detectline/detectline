/**
 * Page performance measurement: real Chromium + a local server. Weight is counted correctly by type and
 * origin, shifts / long tasks / first input are measured, redirects and second visits aren't measured;
 * the weight measurement is identical across repeats.
 */
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { crc32, deflateSync } from "node:zlib";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { chromium, type Browser } from "playwright";
import { watchPerformance } from "./performance";

/**
 * A valid, incompressible PNG (noise): the browser downloads all of it. With invalid image data
 * Chromium cuts the download short and the byte count fluctuates.
 */
function noisePng(width: number, height: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body) >>> 0);
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const raw = randomBytes((width * 3 + 1) * height);
  // The first byte of each row is the filter type (0: none)
  for (let i = 0; i < raw.length; i += width * 3 + 1) raw[i] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
const BIG_IMAGE = noisePng(580, 580);
const LIB_JS = `/* ${"x".repeat(50_000)} */ window.libLoaded = true;`;

let server: Server;
let site: string;
let other: string;
let browser: Browser;

before(async () => {
  server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    // The size is given in a header: chunked transfer framing shouldn't change the expected value
    const send = (type: string, body: Buffer) => {
      res.writeHead(200, { "content-type": type, "content-length": body.length });
      res.end(body);
    };
    const html = (body: string) => {
      send("text/html; charset=utf-8", Buffer.from(`<!doctype html><title>T</title>${body}`));
    };
    switch (path) {
      case "/heavy":
        return html(
          `<h1>Heavy</h1><img src="/big.png" width="10" height="10"><script src="${other}/lib.js"></script>`,
        );
      case "/big.png":
        return send("image/png", BIG_IMAGE);
      case "/lib.js":
        return send("text/javascript", Buffer.from(LIB_JS));
      case "/stable":
        return html(`<h1>Stable page</h1><p>Some text that paints.</p><button>Buy</button>`);
      case "/shift":
        // A late banner pushes content down (a typical CLS bug)
        return html(`<h1>Shift</h1><p>Content</p><p>More content</p>
          <script>setTimeout(() => {
            const b = document.createElement("div");
            b.style.height = "300px";
            b.textContent = "Late banner";
            document.body.prepend(b);
          }, 300)</script>`);
      case "/busy":
        // A heavy script right after the page opens. The browser may miss a very early task during
        // parsing before it starts observing (see performance.ts)
        return html(
          `<h1>Busy</h1><script>setTimeout(() => { const end = Date.now() + 300; while (Date.now() < end) {} }, 50)</script>`,
        );
      case "/landing":
        res.writeHead(302, { location: "/target" });
        return res.end();
      case "/target":
        return html(`<h1>Target</h1>`);
      default:
        res.writeHead(404);
        return res.end();
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  site = `http://127.0.0.1:${port}`;
  // The same server, a different origin: counted like a third party
  other = `http://localhost:${port}`;
  browser = await chromium.launch({ headless: true });
});

after(async () => {
  await browser.close();
  await new Promise<void>((r) => server.close(() => r()));
});

/** Opens pages in order (with a short wait on each for the measurement to settle) and returns the result. */
async function measure(
  paths: string[],
  between?: (page: import("playwright").Page) => Promise<void>,
) {
  const context = await browser.newContext();
  try {
    const perf = await watchPerformance(context, `${site}/`);
    const page = await context.newPage();
    for (const p of paths) {
      await page.goto(`${site}${p}`, { waitUntil: "load" });
      await page.waitForTimeout(700);
      await between?.(page);
      await perf.sample(page);
    }
    return await perf.results(page, (s) => s);
  } finally {
    await context.close();
  }
}

describe("page performance", { timeout: 120_000 }, () => {
  it("weight by type and origin; largest files; document status", async () => {
    const [heavy] = await measure(["/heavy"]);
    assert.ok(heavy);
    assert.equal(heavy.path, "/heavy");
    assert.equal(heavy.status, 200);
    assert.equal(heavy.requests, 3);
    assert.equal(heavy.bytes.image, BIG_IMAGE.length);
    assert.equal(heavy.bytes.script, Buffer.byteLength(LIB_JS));
    assert.equal(heavy.bytes.thirdParty, Buffer.byteLength(LIB_JS));
    assert.ok(heavy.bytes.document > 0);
    assert.equal(heavy.bytes.total, heavy.bytes.document + heavy.bytes.script + heavy.bytes.image);
    assert.deepEqual(
      heavy.largest.slice(0, 2).map((f) => [f.url, f.type]),
      [
        ["/big.png", "image"],
        [`${other}/lib.js`, "script"],
      ],
    );
  });

  it("a late content shift is measured as CLS; CLS 0 on a page without shifts", async () => {
    const [shift, stable] = await measure(["/shift", "/stable"]);
    assert.ok(shift && stable);
    assert.ok((shift.cls ?? 0) > 0.05, `CLS ${shift.cls}`);
    assert.equal(stable.cls, 0);
    assert.ok((stable.fcpMs ?? 0) > 0 && (stable.lcpMs ?? 0) > 0);
    assert.ok((stable.ttfbMs ?? 0) > 0 && (stable.loadMs ?? 0) > 0);
  });

  it("a blocking script is measured as TBT", async () => {
    const [busy] = await measure(["/busy"]);
    assert.ok(busy);
    assert.ok((busy.tbtMs ?? 0) >= 200, `TBT ${busy.tbtMs}`);
  });

  it("the agent's first click is recorded (a marker that LCP may have been cut short)", async () => {
    const [stable] = await measure(["/stable"], async (page) => {
      await page.getByRole("button", { name: "Buy" }).click();
    });
    assert.ok((stable?.firstInputMs ?? 0) > 0);
  });

  it("redirect intermediate steps and a second visit to the same page aren't measured", async () => {
    const results = await measure(["/landing", "/stable", "/stable"]);
    assert.deepEqual(
      results.map((r) => r.path),
      ["/target", "/stable"],
    );
  });

  it("weight and request count are identical across repeats (stable measurement)", async () => {
    const runs = [];
    for (let i = 0; i < 5; i++) runs.push((await measure(["/heavy"]))[0]!);
    for (const r of runs) {
      assert.deepEqual(r.bytes, runs[0]!.bytes);
      assert.equal(r.requests, runs[0]!.requests);
    }
  });
});
