/** A malicious page can't bloat the view or fill the disk with downloads. */
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";

process.env.ALLOW_PRIVATE_TARGETS = "true";
const { openSession, snapshot } = await import("./session");
const { DEVICE_PROFILES } = await import("./devices");

let server: Server;
let origin = "";
let sent = 0;

before(async () => {
  server = createServer((req, res) => {
    if (req.url === "/download") {
      res.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-disposition": "attachment; filename=x.bin",
      });
      const t = setInterval(() => {
        sent += 1e6;
        res.write(Buffer.alloc(1e6));
      }, 10);
      res.on("close", () => clearInterval(t));
      return;
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end(
      req.url?.startsWith("/title")
        ? `<title>${"T".repeat(200_000)}</title><h1>Page</h1>`
        : `<h1>Page</h1><a href="/download">Get</a>`,
    );
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});

for (const device of [DEVICE_PROFILES.desktop, DEVICE_PROFILES.iphone_17_pro]) {
  describe(`limits (${device.browser ?? "chromium"})`, { timeout: 60_000 }, () => {
    it("a long title and address are shortened in the view", async () => {
      const s = await openSession(true, { device });
      try {
        await s.page.goto(`${origin}/title?q=${"q".repeat(8_000)}`);
        const view = await snapshot(s.page);
        assert.ok(view.length < 20_000, String(view.length));
        assert.match(view, /Title: T{500}\.\.\.\(truncated\)/);
        assert.match(view, /heading "Page"/);
      } finally {
        await s.close();
      }
    });

    it("an endless download is stopped, the page keeps working", async () => {
      const s = await openSession(true, { device });
      try {
        await s.page.goto(`${origin}/`);
        await s.page.getByRole("link", { name: "Get" }).click();
        await s.page.waitForTimeout(1_000);
        const before = sent;
        await s.page.waitForTimeout(1_500);
        assert.ok(sent - before < 5e6, `${(sent - before) / 1e6} MB more downloaded`);
        await s.page.getByRole("heading", { name: "Page" }).waitFor();
      } finally {
        await s.close();
      }
    });
  });
}
