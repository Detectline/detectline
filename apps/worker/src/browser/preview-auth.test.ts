/**
 * Password-protected preview: in real Chromium the access headers only go to the preview's own address;
 * not to another origin (e.g. a payment provider's iframe). The page's own Authorization header isn't overridden.
 */
import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";

process.env.ALLOW_PRIVATE_TARGETS = "true";
const { openSession } = await import("./session");
const { previewSessionOptions } = await import("../access");

let server: Server;
let port: number;
const seen: { host: string; url: string; headers: IncomingHttpHeaders }[] = [];
const AUTH = `Basic ${Buffer.from("preview:open-sesame").toString("base64")}`;

before(async () => {
  server = createServer((req, res) => {
    seen.push({ host: req.headers.host ?? "", url: req.url ?? "", headers: req.headers });
    const preview = (req.headers.host ?? "").startsWith("127.0.0.1");
    if (preview && req.url === "/" && req.headers.authorization !== AUTH) {
      res.writeHead(401, { "www-authenticate": 'Basic realm="preview"' });
      res.end("Unauthorized");
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    if (req.url === "/api") {
      res.end("ok");
      return;
    }
    if (req.url === "/pay") {
      res.end("<!doctype html><p>Payment form</p>");
      return;
    }
    // The payment iframe is from another origin (localhost); the page calls its own API with its own token
    res.end(
      `<!doctype html><h1>Welcome to the preview</h1>` +
        `<iframe title="Payment" src="http://localhost:${port}/pay"></iframe>` +
        `<script>fetch("/api", { headers: { authorization: "Bearer page-token" } })</script>`,
    );
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as AddressInfo).port;
});

after(() => new Promise<void>((r) => server.close(() => r())));

describe("password-protected preview", { timeout: 60_000 }, () => {
  it("the header only goes to the preview; the page's own Authorization is preserved", async () => {
    const base = `http://127.0.0.1:${port}/`;
    const session = await openSession(
      true,
      previewSessionOptions(base, {
        accounts: [],
        basicAuth: { username: "preview", password: "open-sesame" },
        cloudflareAccess: { clientId: "abc123.access", clientSecret: "cf-secret-0123456789" },
      }),
    );
    try {
      await session.page.goto(base);
      await session.page.getByRole("heading", { name: "Welcome to the preview" }).waitFor();
      await session.page
        .frameLocator('iframe[title="Payment"]')
        .getByText("Payment form")
        .waitFor();
      await session.page.waitForTimeout(300);
    } finally {
      await session.close();
    }
    // The password isn't sent on the first request, only when the preview asks with a 401
    const home = seen.filter((r) => r.url === "/" && r.host.startsWith("127.0.0.1")).at(-1);
    assert.equal(home?.headers.authorization, AUTH);
    assert.equal(home?.headers["cf-access-client-id"], "abc123.access");

    const api = seen.find((r) => r.url === "/api");
    assert.equal(api?.headers.authorization, "Bearer page-token", "the page's header isn't overridden");

    const pay = seen.find((r) => r.url === "/pay");
    assert.ok(pay, "the iframe must load");
    assert.equal(pay.headers.authorization, undefined, "no password goes to another origin");
    assert.equal(pay.headers["cf-access-client-secret"], undefined);
  });

  it("without the header the preview returns 401 (the test server itself)", async () => {
    const session = await openSession(true);
    try {
      const res = await session.page.goto(`http://127.0.0.1:${port}/`);
      assert.equal(res?.status(), 401);
    } finally {
      await session.close();
    }
  });
});
