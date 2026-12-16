/**
 * Video recording and the sensitive field mask in the video: real Chromium, a page + iframe served from two
 * different addresses (payment forms are usually iframes from another site).
 */
import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

process.env.ALLOW_PRIVATE_TARGETS = "true";
const { openSession } = await import("./session");

let server: Server;
let port: number;

before(async () => {
  server = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    if (req.url === "/pay") {
      res.end(
        `<!doctype html><label>Card number <input name="cardNumber"></label>` +
          `<label>CVC <input name="cvc"></label>`,
      );
      return;
    }
    // The iframe is from another address (localhost <-> 127.0.0.1): a different origin
    res.end(
      `<!doctype html><label>Email <input type="email" name="email"></label>` +
        `<label>Password <input type="password" name="password"></label>` +
        `<iframe title="Payment" src="http://localhost:${port}/pay"></iframe>`,
    );
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as AddressInfo).port;
});

after(() => new Promise<void>((r) => server.close(() => r())));

/** How the field is drawn in the video: text color, text fill color and background. */
const paintOf = (el: Element) => {
  const s = getComputedStyle(el);
  return { color: s.color, fill: s.webkitTextFillColor, bg: s.backgroundColor };
};
const HIDDEN = { color: "rgba(0, 0, 0, 0)", fill: "rgba(0, 0, 0, 0)", bg: "rgb(0, 0, 0)" };

describe("video recording", { timeout: 60_000 }, () => {
  it("sensitive fields become black boxes on the main page and in a cross-origin iframe, others don't", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "dl-video-test-"));
    const session = await openSession(true, { recordVideoDir: dir });
    try {
      await session.page.goto(`http://127.0.0.1:${port}/`);
      const frame = session.page.frameLocator('iframe[title="Payment"]');
      await frame.locator('input[name="cvc"]').waitFor();
      await session.page.getByRole("textbox", { name: "Password" }).fill("4821");
      await frame.getByRole("textbox", { name: "Card number" }).fill("5528790000000008");

      assert.deepEqual(
        await session.page.locator('input[name="password"]').evaluate(paintOf),
        HIDDEN,
      );
      assert.deepEqual(await frame.locator('input[name="cardNumber"]').evaluate(paintOf), HIDDEN);
      assert.deepEqual(await frame.locator('input[name="cvc"]').evaluate(paintOf), HIDDEN);
      // A non-sensitive field stays as is
      assert.notDeepEqual(
        await session.page.locator('input[name="email"]').evaluate(paintOf),
        HIDDEN,
      );
      // Only the appearance changes: the value and the tree the agent sees stay the same
      assert.equal(await session.page.locator('input[name="password"]').inputValue(), "4821");
    } finally {
      await session.close();
    }
    const file = await session.videoPath();
    assert.ok(file, "there must be a video path");
    assert.ok((await stat(file)).size > 0, "the video file must not be empty");
    await rm(dir, { recursive: true, force: true });
  });

  it("no mask is added and there's no video when recording is off", async () => {
    const session = await openSession(true);
    try {
      await session.page.goto(`http://127.0.0.1:${port}/`);
      assert.notDeepEqual(
        await session.page.locator('input[name="password"]').evaluate(paintOf),
        HIDDEN,
      );
    } finally {
      await session.close();
    }
    assert.equal(await session.videoPath(), undefined);
  });
});
