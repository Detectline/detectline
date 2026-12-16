/**
 * SSRF protection with the egress proxy: real Chromium + local servers.
 *
 * In the test 127.0.0.2 plays "the public internet" and 127.0.0.1 "the internal network" (like Redis,
 * metadata); the name resolver is stubbed and how many times each name is asked is counted. The
 * internal server counts every incoming TCP connection: no connection should reach it in any test.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, it } from "node:test";

process.env.ALLOW_PRIVATE_TARGETS = "false";
const { openSession } = await import("./session");
const { startEgressProxy } = await import("./egress-proxy");

const PUBLIC_IP = "127.0.0.2";
const INTERNAL_IP = "127.0.0.1";
const isPrivate = (ip: string) => ip !== PUBLIC_IP;

let port: number;
let shop: Server;
let internal: Server;
let internalConnections = 0;
const lookups: Record<string, number> = {};
let lastShopRequest: { headers: Record<string, unknown>; body: string } | null = null;

/** Stub DNS: rebind.test returns a public address on the first query, an internal one afterwards. */
async function lookup(host: string): Promise<string[]> {
  lookups[host] = (lookups[host] ?? 0) + 1;
  switch (host) {
    case "shop.test":
      return [PUBLIC_IP];
    case "rebind.test":
      return lookups[host] === 1 ? [PUBLIC_IP] : [INTERNAL_IP];
    case "mixed.test":
      return [PUBLIC_IP, INTERNAL_IP];
    case "internal.test":
      return [INTERNAL_IP];
    case "localhost":
      return [PUBLIC_IP]; // the name must still be blocked
    default:
      throw new Error("ENOTFOUND");
  }
}

/** The smallest WebSocket handshake: if the connection opens, onopen runs on the page. */
/** Connections upgraded to WebSocket: closed separately when the server shuts down. */
const upgraded = new Set<import("node:stream").Duplex>();

function acceptWebSocket(server: Server) {
  server.on("upgrade", (req, socket) => {
    upgraded.add(socket);
    socket.on("close", () => upgraded.delete(socket));
    const accept = createHash("sha1")
      .update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
  });
}

before(async () => {
  shop = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      lastShopRequest = { headers: req.headers, body };
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<!doctype html><title>shop</title><h1>shop</h1>");
    });
  });
  acceptWebSocket(shop);
  await new Promise<void>((r) => shop.listen(0, PUBLIC_IP, r));
  port = (shop.address() as AddressInfo).port;
  internal = createServer((_req, res) => res.end("<title>internal</title>internal"));
  acceptWebSocket(internal);
  internal.on("connection", () => (internalConnections += 1));
  await new Promise<void>((r) => internal.listen(port, INTERNAL_IP, r));
});

after(async () => {
  // Open keep-alive and WebSocket connections must close too, or the process doesn't exit
  for (const socket of upgraded) socket.destroy();
  for (const server of [shop, internal]) {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

beforeEach(() => {
  internalConnections = 0;
  for (const k of Object.keys(lookups)) delete lookups[k];
});

async function session() {
  return openSession(true, { egress: { lookup, isPrivate } });
}

/** Tries to open a WebSocket in the page: "open" or "error". */
const tryWebSocket = (url: string) =>
  `new Promise((resolve) => {
    const ws = new WebSocket(${JSON.stringify(url)});
    ws.onopen = () => { ws.close(); resolve("open"); };
    ws.onerror = () => resolve("error");
    setTimeout(() => resolve("timeout"), 4000);
  })`;

describe("egress proxy (SSRF)", { timeout: 120_000 }, () => {
  it("an allowed site is reached through the proxy; internal addresses and names are blocked", async () => {
    const s = await session();
    try {
      await s.page.goto(`http://shop.test:${port}/`);
      assert.equal(await s.page.title(), "shop");
      for (const url of [
        `http://${INTERNAL_IP}:${port}/`,
        `http://internal.test:${port}/`,
        `http://localhost:${port}/`,
        `http://mixed.test:${port}/`,
      ]) {
        const result = await s.page.evaluate(
          `fetch(${JSON.stringify(url)}).then((r) => "reached " + r.status, () => "blocked")`,
        );
        assert.equal(result, "blocked", url);
      }
      assert.equal(internalConnections, 0);
    } finally {
      await s.close();
    }
  });

  it("DNS rebinding: a name returning public at the check and internal at connect can't reach the internal network", async () => {
    // The stub DNS returns public on the first query (the address check), internal afterwards. Previously
    // Chromium could resolve the name again itself and connect internally; now the proxy opens the connection.
    const s = await session();
    try {
      await s.page.goto(`http://rebind.test:${port}/`).catch(() => null);
      for (let i = 0; i < 3; i++) await s.page.reload().catch(() => null);
      assert.ok((lookups["rebind.test"] ?? 0) > 1, "the name was looked up again");
      assert.equal(internalConnections, 0, "no connection may reach the internal network");
    } finally {
      await s.close();
    }
  });

  it("the connection opens to the checked address (the name isn't resolved twice for the same connection)", async () => {
    const proxy = await startEgressProxy({ allowPrivate: false, lookup, isPrivate });
    const viaProxy = () =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        const { port: proxyPort } = new URL(proxy.url);
        request(
          { host: "127.0.0.1", port: Number(proxyPort), path: `http://rebind.test:${port}/` },
          (res) => {
            let body = "";
            res.on("data", (d) => (body += d));
            res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
          },
        )
          .on("error", reject)
          .end();
      });
    try {
      // First request: the name was resolved once (public IP), the connection opened to that address
      const first = await viaProxy();
      assert.equal(first.status, 200);
      assert.match(first.body, /shop/);
      assert.equal(lookups["rebind.test"], 1);
      // Second request: the name now resolves internally, blocked before a connection opens
      const second = await viaProxy();
      assert.equal(second.status, 403);
      assert.equal(lookups["rebind.test"], 2);
      assert.equal(internalConnections, 0);
      assert.deepEqual(proxy.blocked, [`rebind.test:${port}`]);
    } finally {
      await proxy.close();
    }
  });

  it("WebSocket goes through the proxy too: an allowed address opens, an internal one doesn't", async () => {
    const s = await session();
    try {
      await s.page.goto(`http://shop.test:${port}/`);
      assert.equal(await s.page.evaluate(tryWebSocket(`ws://shop.test:${port}/ws`)), "open");
      for (const url of [`ws://${INTERNAL_IP}:${port}/`, `ws://internal.test:${port}/`]) {
        assert.notEqual(await s.page.evaluate(tryWebSocket(url)), "open", url);
      }
      assert.equal(internalConnections, 0, "no WebSocket connection may reach the internal network");
    } finally {
      await s.close();
    }
  });

  it("plain HTTP request: the body is forwarded, proxy headers don't go to the other side", async () => {
    const proxy = await startEgressProxy({ allowPrivate: false, lookup, isPrivate });
    try {
      const { port: proxyPort } = new URL(proxy.url);
      const status = await new Promise<number>((resolve, reject) => {
        const req = request(
          {
            host: "127.0.0.1",
            port: Number(proxyPort),
            method: "POST",
            path: `http://shop.test:${port}/order?x=1`,
            headers: { "proxy-connection": "keep-alive", "content-type": "text/plain" },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on("error", reject);
        req.end("hello");
      });
      assert.equal(status, 200);
      assert.equal(lastShopRequest?.body, "hello");
      assert.equal(lastShopRequest?.headers["proxy-connection"], undefined);
      assert.equal(lastShopRequest?.headers.host, `shop.test:${port}`);
      assert.deepEqual(proxy.blocked, []);
    } finally {
      await proxy.close();
    }
  });

  it("in local development (allowed) internal addresses are reachable", async () => {
    const proxy = await startEgressProxy({ allowPrivate: true, lookup, isPrivate });
    try {
      const { port: proxyPort } = new URL(proxy.url);
      const status = await new Promise<number>((resolve, reject) => {
        request(
          { host: "127.0.0.1", port: Number(proxyPort), path: `http://${INTERNAL_IP}:${port}/` },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        )
          .on("error", reject)
          .end();
      });
      assert.equal(status, 200);
      assert.equal(internalConnections, 1);
    } finally {
      await proxy.close();
    }
  });
});
