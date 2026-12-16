/**
 * The double submission detector: real Chromium + a local server. The same mutating request sent twice at
 * once is caught; a single submission, a spaced repeat, a different body, GET, sendBeacon and requests to
 * another site don't raise alarms.
 */
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { chromium, type Browser, type Page } from "playwright";
import { describeDuplicateRequests, watchDuplicateRequests } from "./duplicate-requests";

let server: Server;
let base: string;
let other: string;
let browser: Browser;

before(async () => {
  server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    if (path.startsWith("/api/")) {
      res.writeHead(200, {
        "access-control-allow-origin": "*",
        "content-type": "application/json",
      });
      res.end("{}");
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><title>Shop</title><h1>Shop</h1>`);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  base = `http://127.0.0.1:${port}`;
  // The same server, a different origin
  other = `http://localhost:${port}`;
  browser = await chromium.launch();
});

after(async () => {
  await browser.close();
  await new Promise<void>((r) => server.close(() => r()));
});

async function run(script: string) {
  const context = await browser.newContext();
  const watcher = watchDuplicateRequests(context, base);
  const page: Page = await context.newPage();
  await page.goto(`${base}/`);
  await page.evaluate(script);
  // A short margin for the requests to start
  await page.waitForTimeout(400);
  const found = watcher.drain();
  const mutations = watcher.mutations();
  await context.close();
  return { found, mutations };
}

describe("watchDuplicateRequests", () => {
  it("catches the same order sent twice at once", async () => {
    const { found, mutations } = await run(`(() => {
      const send = () => fetch('/api/order?token=abc', { method: 'POST', body: '{"sku":"shirt"}' });
      send(); send();
    })()`);
    assert.deepEqual(found, [{ method: "POST", path: "/api/order", count: 2 }]);
    assert.equal(mutations, 2);
  });

  it("three copies count as a single finding", async () => {
    const { found } = await run(`(() => {
      for (let i = 0; i < 3; i++) fetch('/api/pay', { method: 'POST', body: 'x' });
    })()`);
    assert.deepEqual(found, [{ method: "POST", path: "/api/pay", count: 3 }]);
  });

  it("a single submission, a spaced repeat, a different body and GET don't raise alarms", async () => {
    const { found, mutations } = await run(`(async () => {
      fetch('/api/order', { method: 'POST', body: 'a' });
      fetch('/api/order', { method: 'POST', body: 'b' });
      fetch('/api/list'); fetch('/api/list');
      await new Promise((r) => setTimeout(r, 400));
      fetch('/api/order', { method: 'POST', body: 'a' });
    })()`);
    assert.deepEqual(found, []);
    assert.equal(mutations, 3);
  });

  it("sendBeacon and requests to another site don't count", async () => {
    const { found, mutations } = await run(`(() => {
      navigator.sendBeacon('/api/track', 'x'); navigator.sendBeacon('/api/track', 'x');
      fetch('${other}/api/order', { method: 'POST', body: 'a' });
      fetch('${other}/api/order', { method: 'POST', body: 'a' });
    })()`);
    assert.deepEqual(found, []);
    assert.equal(mutations, 0);
  });

  it("the text sent to the model", () => {
    assert.equal(
      describeDuplicateRequests([{ method: "POST", path: "/api/order", count: 2 }]),
      "Duplicate requests since your last action (one action sent the same request more than once, which can create duplicate orders or charges):\n- POST /api/order was sent 2 times at the same moment",
    );
    assert.equal(describeDuplicateRequests([]), "");
  });
});
