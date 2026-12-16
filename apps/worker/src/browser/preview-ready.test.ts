/**
 * Waiting for the preview on the first open: real Chromium + a local server. Waits pass instantly with a
 * fake `sleep` (the intervals waited are recorded).
 */
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, it } from "node:test";
import { chromium, type Browser } from "playwright";
import { openFirstPage, PreviewNotReadyError } from "./preview-ready";

let browser: Browser;
let server: Server;
let base: string;
/** Status codes to return on each request to the path (200 once they run out). */
let script: Record<string, Array<number | "vercel-not-found">> = {};
const hits: Record<string, number> = {};

before(async () => {
  server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    hits[path] = (hits[path] ?? 0) + 1;
    const next = script[path]?.shift();
    if (next === "vercel-not-found") {
      res.writeHead(404, { "x-vercel-error": "DEPLOYMENT_NOT_FOUND" });
      return res.end("The deployment could not be found on Vercel.");
    }
    const status = next ?? 200;
    res.writeHead(status, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><title>${status}</title><h1>Status ${status}</h1>`);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  browser = await chromium.launch({ headless: true });
});

after(async () => {
  await browser.close();
  await new Promise<void>((r) => server.close(() => r()));
});

beforeEach(() => {
  script = {};
  for (const k of Object.keys(hits)) delete hits[k];
});

async function open(path: string, timeoutMs = 30_000, onSleep?: () => Promise<void>) {
  const context = await browser.newContext();
  const page = await context.newPage();
  const waits: number[] = [];
  let retries = 0;
  try {
    const result = await openFirstPage(page, `${base}${path}`, {
      timeoutMs,
      beforeRetry: () => {
        retries += 1;
      },
      sleep: async (ms) => {
        waits.push(ms);
        await onSleep?.();
      },
    });
    return { ...result, waits, retries, title: await page.title() };
  } finally {
    await context.close();
  }
}

describe("openFirstPage", { timeout: 60_000 }, () => {
  it("5xx is retried; once ready the opened page stays", async () => {
    script["/"] = [503, 502];
    const r = await open("/");
    assert.deepEqual([r.attempts, r.retries, r.waits, r.title], [3, 2, [2000, 4000], "200"]);
  });

  it("Vercel DEPLOYMENT_NOT_FOUND is retried; other 4xx aren't", async () => {
    script["/fresh"] = ["vercel-not-found"];
    assert.equal((await open("/fresh")).attempts, 2);
    script["/missing"] = [404, 404, 404];
    const r = await open("/missing");
    assert.deepEqual([r.attempts, r.title, hits["/missing"]], [1, "404", 1]);
  });

  it("a server not listening yet: the connection error is retried", async () => {
    const late = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<title>up</title>");
    });
    await new Promise<void>((r) => late.listen(0, "127.0.0.1", r));
    const port = (late.address() as AddressInfo).port;
    await new Promise<void>((r) => late.close(() => r()));
    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      const r = await openFirstPage(page, `http://127.0.0.1:${port}/`, {
        timeoutMs: 30_000,
        // The server comes up during the first wait
        sleep: () =>
          late.listening
            ? Promise.resolve()
            : new Promise<void>((res) => late.listen(port, "127.0.0.1", () => res())),
      });
      assert.equal(r.attempts, 2);
      assert.equal(await page.title(), "up");
    } finally {
      await context.close();
      await new Promise<void>((r) => late.close(() => r()));
    }
  });

  it("PreviewNotReadyError with a clear message if it never opens", async () => {
    script["/down"] = Array(10).fill(503);
    await assert.rejects(open("/down", 3_000), (err: unknown) => {
      assert.ok(err instanceof PreviewNotReadyError);
      assert.match(
        err.message,
        /^The preview did not respond within \d+ s \(last answer: HTTP 503\)\./,
      );
      assert.match(err.message, /run the test again when the preview is up/);
      return true;
    });
    assert.equal(hits["/down"], 2, "attempts end when time runs out");
  });

  it("our own request block isn't retried", async () => {
    const context = await browser.newContext();
    await context.route("**/*", (route) => route.abort("blockedbyclient"));
    const page = await context.newPage();
    try {
      await assert.rejects(
        openFirstPage(page, `${base}/`, {
          timeoutMs: 30_000,
          sleep: async () => assert.fail("beklenmemeli"),
        }),
        /private or blocked network/,
      );
    } finally {
      await context.close();
    }
  });

  it("when off (0) a single open, the status code isn't checked (the old behavior)", async () => {
    script["/"] = [503];
    const r = await open("/", 0);
    assert.deepEqual([r.attempts, r.waits, r.title], [1, [], "503"]);
  });
});
