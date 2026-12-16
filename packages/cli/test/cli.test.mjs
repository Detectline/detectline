// CLI end to end: runs as a real process against a fake Detectline API.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const BIN = fileURLToPath(new URL("../bin/detectline.mjs", import.meta.url));
const KEY = "dl_" + "a".repeat(43);
let server;
let base;
const seen = [];
let polls = 0;
let final = "failed";

const runView = (status) => ({
  id: "r1",
  status,
  done: ["passed", "failed", "error", "cancelled"].includes(status),
  name: "Checkout",
  url: "https://staging.acme.com",
  device: "desktop",
  summary: status === "failed" ? "The total ignores the discount." : null,
  problems:
    status === "failed"
      ? [{ kind: "amount", what: "Expected 90.00, got 100.00", where: "Check Total" }]
      : [],
  chargedUsd: 0.3,
  detailsUrl: "https://detectline.ai/dashboard/runs/r1",
  reproUrl: status === "failed" ? "https://detectline.ai/api/runs/r1/repro.spec.ts" : null,
});

before(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.push({
        method: req.method,
        url: req.url,
        auth: req.headers.authorization,
        body: body && JSON.parse(body),
      });
      res.setHeader("content-type", "application/json");
      if (req.headers.authorization !== `Bearer ${KEY}`) {
        res.statusCode = 401;
        return res.end(JSON.stringify({ error: "unauthorized" }));
      }
      if (req.method === "POST" && req.url === "/v1/runs") {
        const b = JSON.parse(body);
        if (b.project === "acme/missing") {
          res.statusCode = 404;
          return res.end(
            JSON.stringify({
              error: "project_not_found",
              message: "No project named acme/missing in this team.",
            }),
          );
        }
        res.statusCode = 201;
        return res.end(JSON.stringify({ ...runView("queued"), estimateUsd: 0.4 }));
      }
      if (req.url === "/v1/runs/r1") {
        polls++;
        return res.end(JSON.stringify(runView(polls < 2 ? "running" : final)));
      }
      if (req.url === "/v1/projects")
        return res.end(JSON.stringify({ projects: [{ id: 1, name: "acme/shop" }] }));
      res.statusCode = 404;
      res.end("{}");
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

function cli(args, env = {}) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [BIN, ...args], {
      env: {
        ...process.env,
        DETECTLINE_API_URL: base,
        DETECTLINE_API_KEY: KEY,
        DETECTLINE_POLL_MS: "10",
        ...env,
      },
    });
    let out = "";
    let err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("close", (code) => resolve({ code, out, err }));
  });
}

describe("detectline CLI", () => {
  it("run: starts and waits; exits 1 and lists problems when some are found", async () => {
    polls = 0;
    const r = await cli([
      "run",
      "--project",
      "acme/shop",
      "--url",
      "https://staging.acme.com",
      "--instructions",
      "Check the cart total",
    ]);
    assert.equal(r.code, 1, r.err);
    assert.match(r.out, /✖ Found problems {2}Checkout on https:\/\/staging\.acme\.com/);
    assert.match(r.out, /- Expected 90\.00, got 100\.00 \(Check Total\)/);
    assert.match(
      r.out,
      /Playwright test: https:\/\/detectline\.ai\/api\/runs\/r1\/repro\.spec\.ts/,
    );
    const post = seen.find((s) => s.method === "POST");
    assert.deepEqual(post.body, {
      project: "acme/shop",
      url: "https://staging.acme.com",
      instructions: "Check the cart total",
    });
    assert.equal(post.auth, `Bearer ${KEY}`);
  });

  it("exits 0 on pass; --json prints the result as JSON", async () => {
    polls = 0;
    final = "passed";
    const r = await cli([
      "run",
      "--project",
      "acme/shop",
      "--url",
      "https://staging.acme.com",
      "--json",
    ]);
    assert.equal(r.code, 0, r.err);
    assert.equal(JSON.parse(r.out).status, "passed");
  });

  it("--no-wait doesn't wait; errors are readable, exit 2", async () => {
    const r = await cli([
      "run",
      "--project",
      "acme/shop",
      "--url",
      "https://staging.acme.com",
      "--no-wait",
    ]);
    assert.equal(r.code, 0);
    assert.match(r.err, /Started r1 \(estimate \$0\.40\)/);
    const missing = await cli(["run", "--project", "acme/missing", "--url", "https://x.test"]);
    assert.equal(missing.code, 2);
    assert.match(missing.err, /detectline: No project named acme\/missing/);
    const badKey = await cli(["projects"], { DETECTLINE_API_KEY: "dl_wrong" });
    assert.equal(badKey.code, 2);
    assert.match(badKey.err, /API key was not accepted/);
    const noKey = await cli(["projects"], { DETECTLINE_API_KEY: "" });
    assert.match(noKey.err, /Set DETECTLINE_API_KEY/);
    const badDevice = await cli([
      "run",
      "--project",
      "a/b",
      "--url",
      "https://x.test",
      "--device",
      "nokia",
    ]);
    assert.match(badDevice.err, /--device must be one of/);
  });

  it("projects ve status", async () => {
    assert.equal((await cli(["projects"])).out.trim(), "acme/shop");
    polls = 5;
    final = "passed";
    const s = await cli(["status", "r1"]);
    assert.equal(s.code, 0);
    assert.match(s.out, /✔ Passed/);
  });
});
