/**
 * The page problem collector: real Chromium. The site is served from 127.0.0.1, "another site" from the
 * same server's localhost address (a different origin).
 */
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";

process.env.ALLOW_PRIVATE_TARGETS = "true";
const { openSession } = await import("./session");
const { describePageProblems, watchPageProblems } = await import("./page-problems");

let server: Server;
let port: number;

before(async () => {
  server = createServer((req, res) => {
    const cors = { "access-control-allow-origin": "*" };
    const path = new URL(req.url ?? "/", "http://x").pathname;
    if (path === "/api/fail") {
      res.writeHead(500, cors);
      res.end("boom");
      return;
    }
    if (path === "/api/missing") {
      res.writeHead(404, cors);
      res.end("nope");
      return;
    }
    if (path === "/third-party.js") {
      res.writeHead(200, { "content-type": "text/javascript" });
      res.end("throw new Error('third party broke')");
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><title>Shop</title>
      <script src="http://localhost:${port}/third-party.js"></script>
      <button id="go">Go</button>
      <script>
        document.getElementById("go").onclick = async () => {
          await fetch("/api/fail?token=secret123", { method: "POST" });
          await fetch("/api/missing");
          await fetch("http://localhost:${port}/api/fail").catch(() => {});
          setTimeout(() => { undefinedThing.call(); }, 0);
          setTimeout(() => { undefinedThing.call(); }, 0);
        };
      </script>`);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as AddressInfo).port;
});

after(() => new Promise<void>((r) => server.close(() => r())));

describe("watchPageProblems", { timeout: 60_000 }, () => {
  it("only counts the site's own JS errors and 5xx from its own address", async () => {
    const session = await openSession(true);
    try {
      const site = `http://127.0.0.1:${port}/`;
      const watcher = watchPageProblems(session.page, site);
      await session.page.goto(site);
      // An error from a script loaded from another site doesn't count
      assert.deepEqual(watcher.drain(), []);

      await session.page.click("#go");
      await session.page.waitForTimeout(500);
      const problems = watcher.drain();
      assert.deepEqual(problems, [
        {
          kind: "server_error",
          message: "POST /api/fail returned 500",
          method: "POST",
          path: "/api/fail",
          status: 500,
        },
        { kind: "js_error", message: "ReferenceError: undefinedThing is not defined" },
      ]);
      // The query string (token) doesn't enter the message; the same JS error twice counts once
      assert.ok(!JSON.stringify(problems).includes("secret123"));
      // The drained buffer doesn't give it again, but everything is kept for the run
      assert.deepEqual(watcher.drain(), []);
      assert.equal(watcher.all().length, 2);
    } finally {
      await session.close();
    }
  });

  it("the text sent to the model is English and empty without problems", () => {
    assert.equal(describePageProblems([]), "");
    assert.equal(
      describePageProblems([
        { kind: "server_error", message: "POST /api/cart returned 500" },
        { kind: "js_error", message: "TypeError: x is undefined" },
      ]),
      "Page problems since your last action:\n- Server error: POST /api/cart returned 500\n- JavaScript error: TypeError: x is undefined",
    );
  });
});
