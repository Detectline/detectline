/**
 * A protected preview's secrets (Vercel, Cloudflare Access, Basic auth) only go to the preview in real
 * browsers; they aren't carried to another site on redirect.
 */
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";

process.env.ALLOW_PRIVATE_TARGETS = "true";
const { openSession } = await import("./session");
const { DEVICE_PROFILES } = await import("./devices");
const { previewSessionOptions } = await import("../access");

const VERCEL = "vercel-secret-0123456789";
const CF = "cf-secret-0123456789";
const BASIC = `Basic ${Buffer.from("preview:open-sesame").toString("base64")}`;

/** The site's protection: which secret, whether it leaves a cookie. */
let mode: { gate: "vercel" | "cf" | "basic"; cookie: boolean; redirectOnCookie?: boolean };
let site: Server;
let other: Server;
let origin = "";
let otherOrigin = "";
const siteLog: Array<{ method: string; url: string; headers: IncomingMessage["headers"] }> = [];
const otherLog: Array<{ url: string; headers: IncomingMessage["headers"] }> = [];

before(async () => {
  other = createServer((req, res) => {
    otherLog.push({ url: req.url ?? "", headers: req.headers });
    if (req.url === "/challenge") {
      res.writeHead(401, { "www-authenticate": 'Basic realm="x"' }).end("denied");
      return;
    }
    res.writeHead(200, { "content-type": "text/html", "access-control-allow-origin": "*" });
    res.end("<h1>Other site</h1>");
  });
  await new Promise<void>((r) => other.listen(0, "127.0.0.1", r));
  otherOrigin = `http://localhost:${(other.address() as AddressInfo).port}`;

  site = createServer((req, res) => {
    const url = req.url ?? "";
    siteLog.push({ method: req.method ?? "", url, headers: req.headers });
    const cookies = req.headers.cookie ?? "";
    const header =
      mode.gate === "vercel"
        ? req.headers["x-vercel-protection-bypass"] === VERCEL
        : mode.gate === "cf"
          ? req.headers["cf-access-client-secret"] === CF
          : req.headers.authorization === BASIC;
    const name = mode.gate === "vercel" ? "_vercel_jwt" : "CF_Authorization";
    const byCookie = mode.cookie && cookies.includes(`${name}=ok`);
    if (!header && !byCookie) {
      res.writeHead(401, mode.gate === "basic" ? { "www-authenticate": 'Basic realm="p"' } : {});
      res.end("Unauthorized");
      return;
    }
    const set: Record<string, string> =
      mode.cookie && !byCookie ? { "set-cookie": `${name}=ok; Path=/; HttpOnly` } : {};
    if (set["set-cookie"] && mode.redirectOnCookie) {
      res.writeHead(307, { ...set, location: url }).end();
      return;
    }
    if (url === "/out")
      return void res.writeHead(302, { ...set, location: `${otherOrigin}/in` }).end();
    if (url === "/out-challenge") {
      return void res.writeHead(302, { ...set, location: `${otherOrigin}/challenge` }).end();
    }
    if (url === "/asset") {
      return void res.writeHead(302, { ...set, location: `${otherOrigin}/asset` }).end();
    }
    if (url === "/old") return void res.writeHead(302, { ...set, location: "/new" }).end();
    if (url === "/data") return void res.writeHead(200, set).end("same-origin-data");
    if (url === "/save") return void res.writeHead(200, set).end(`saved ${req.method}`);
    res.writeHead(200, { "content-type": "text/html", ...set });
    res.end(`<!doctype html><h1>Preview ${url}</h1>`);
  });
  await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
});

after(async () => {
  for (const s of [site, other]) {
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
  }
});

const noSecrets = () => {
  assert.ok(otherLog.length > 0, "the other site must have been visited");
  for (const r of otherLog) {
    const all = JSON.stringify(r.headers);
    for (const s of [VERCEL, CF, "abc123.access", BASIC.slice(6)]) {
      assert.ok(!all.includes(s), `${r.url} received a secret`);
    }
    assert.equal(r.headers["x-vercel-set-bypass-cookie"], undefined);
  }
};

const DEVICES = [DEVICE_PROFILES.desktop, DEVICE_PROFILES.iphone_17_pro];
const MODES = [
  { gate: "vercel", cookie: true, redirectOnCookie: true },
  { gate: "vercel", cookie: false },
  { gate: "cf", cookie: true },
  { gate: "cf", cookie: false },
  { gate: "basic", cookie: false },
] as const;

for (const device of DEVICES) {
  for (const m of MODES) {
    const label = `${device.browser ?? "chromium"}, ${m.gate}, ${m.cookie ? "çerezli" : "çerezsiz"}`;
    describe(`protected preview (${label})`, { timeout: 60_000 }, () => {
      const open = () => {
        mode = m;
        siteLog.length = 0;
        otherLog.length = 0;
        return openSession(true, {
          device,
          ...previewSessionOptions(origin, {
            accounts: [],
            ...(m.gate === "vercel" ? { vercelBypass: VERCEL } : {}),
            ...(m.gate === "cf"
              ? { cloudflareAccess: { clientId: "abc123.access", clientSecret: CF } }
              : {}),
            ...(m.gate === "basic"
              ? { basicAuth: { username: "preview", password: "open-sesame" } }
              : {}),
          }),
        });
      };

      it("the preview opens; its own redirect, requests and form work", async () => {
        const s = await open();
        try {
          const res = await s.page.goto(`${origin}/`);
          assert.equal(res?.status(), 200);
          await s.page.getByRole("heading", { name: "Preview /" }).waitFor();
          await s.page.goto(`${origin}/old`);
          await s.page.getByRole("heading", { name: "Preview /new" }).waitFor();
          assert.equal(new URL(s.page.url()).pathname, "/new");
          const data = await s.page.evaluate("fetch('/data').then((r) => r.text())");
          assert.equal(data, "same-origin-data");
          const saved = await s.page.evaluate(
            "fetch('/save', { method: 'POST', body: 'x=1' }).then((r) => r.text())",
          );
          assert.equal(saved, "saved POST");
          const accepted = siteLog.filter((r) => r.method === "POST" && r.url === "/save");
          assert.equal(accepted.length, 1, "the POST isn't sent twice");
        } finally {
          await s.close();
        }
      });

      it("no secret goes out on a redirect to another site (navigation, fetch, first request)", async () => {
        // First request: no cookie yet
        let s = await open();
        try {
          await s.page.goto(`${origin}/out`);
          await s.page.getByRole("heading", { name: "Other site" }).waitFor();
          assert.equal(s.page.url(), `${otherOrigin}/in`);
        } finally {
          await s.close();
        }
        noSecrets();

        s = await open();
        try {
          await s.page.goto(`${origin}/`);
          await s.page.getByRole("heading", { name: "Preview /" }).waitFor();
          const text = await s.page.evaluate("fetch('/asset').then((r) => r.text())");
          assert.match(String(text), /Other site/);
          await s.page.goto(`${origin}/out`);
          await s.page.getByRole("heading", { name: "Other site" }).waitFor();
          await s.page.goto(`${origin}/out-challenge`).catch(() => {});
          await s.page.waitForTimeout(300);
        } finally {
          await s.close();
        }
        noSecrets();
        assert.ok(otherLog.some((r) => r.url === "/asset"));
        assert.ok(otherLog.some((r) => r.url === "/challenge"));
      });

      if (m.cookie) {
        it("once the cookie arrives the secret isn't sent again", async () => {
          const s = await open();
          try {
            await s.page.goto(`${origin}/`);
            siteLog.length = 0;
            await s.page.goto(`${origin}/next`);
            await s.page.getByRole("heading", { name: "Preview /next" }).waitFor();
          } finally {
            await s.close();
          }
          const all = JSON.stringify(siteLog.map((r) => r.headers));
          assert.ok(siteLog.length > 0 && !all.includes(VERCEL) && !all.includes(CF));
        });
      }
    });
  }
}
