/**
 * Page performance in the loop: real Chromium + a local server + a fake model. Measurements are written to
 * the run's result per page, never go to the model, and addresses are masked; when off there's no field in
 * the result and the messages to the model are the same.
 */
import assert from "node:assert/strict";
import type Anthropic from "@anthropic-ai/sdk";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { PagePerformance } from "@detectline/shared";

Object.assign(process.env, {
  ALLOW_PRIVATE_TARGETS: "true",
  HEADLESS: "true",
  AGENT_MAX_STEPS: "40",
  RUN_TIMEOUT_MS: "60000",
  STEP_CACHE_ENABLED: "false",
  TRAINING_TRACE_ENABLED: "false",
  TRAINING_TRACES_DIR: "",
});
const { runFlow } = await import("./loop");
type RunFlowOptions = NonNullable<Parameters<typeof runFlow>[3]>;
type Call = { name: string; input?: Record<string, unknown> };

const JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlc2lnbmF0dXJl";

let server: Server;
let base: string;

before(async () => {
  server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    if (path === "/") {
      res.end(`<!doctype html><title>Shop</title><h1>Shop</h1>
        <a href="/product">Product</a> <a href="/reset/${JWT}">Reset</a>`);
      return;
    }
    res.end(`<!doctype html><title>Page</title><h1>${path}</h1><a href="/">Home</a>`);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});

after(() => new Promise<void>((r) => server.close(() => r())));

function model(calls: Call[], seen: string[]): RunFlowOptions["decideFn"] {
  let n = 0;
  return (async (_s: string, messages: Anthropic.Messages.MessageParam[]) => {
    seen.push(JSON.stringify(messages));
    const call = calls[n++];
    if (!call) throw new Error("Fake model: the scenario ran out");
    return {
      id: `m${n}`,
      type: "message",
      role: "assistant",
      model: "fake",
      stop_reason: "tool_use",
      stop_sequence: null,
      content: [{ type: "tool_use", id: `t${n}`, name: call.name, input: call.input ?? {} }],
      usage: {
        input_tokens: 1,
        output_tokens: 1,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
    };
  }) as unknown as RunFlowOptions["decideFn"];
}

const CALLS: Call[] = [
  { name: "click", input: { role: "link", name: "Product" } },
  { name: "click", input: { role: "link", name: "Home" } },
  { name: "click", input: { role: "link", name: "Reset" } },
  { name: "assert_text", input: { text: "reset" } },
  { name: "finish", input: { passed: true, summary: "ok" } },
];

async function run(perfMetrics: boolean) {
  const seen: string[] = [];
  const result = await runFlow(
    { runId: crypto.randomUUID(), baseUrl: base, flow: { name: "perf", instructions: "Browse." } },
    undefined,
    undefined,
    { decideFn: model(CALLS, seen), perfMetrics },
  );
  return { result, seen };
}

describe("page performance in the loop", { timeout: 120_000 }, () => {
  it("visited pages are written to the result with their first load; addresses are masked", async () => {
    const { result, seen } = await run(true);
    assert.equal(result.status, "passed");
    const perf = result.performance ?? [];
    // "/" was opened twice: its first load is measured
    assert.equal(perf.length, 3);
    assert.equal(perf[0]!.path, "/");
    assert.equal(perf[1]!.path, "/product");
    assert.ok(!perf[2]!.path.includes(JWT), "the token in the path must be masked");
    assert.match(perf[2]!.path, /^\/reset\/\[REDACTED/);
    // The agent clicked on "/"
    assert.ok((perf[0]!.firstInputMs ?? 0) > 0);
    for (const p of perf) {
      assert.ok(PagePerformance.safeParse(p).success, JSON.stringify(p));
      assert.ok(p.requests >= 1 && p.bytes.document > 0);
    }
    // No measurement goes to the model
    for (const m of seen) assert.doesNotMatch(m, /lcp|cls|ttfb|firstInput|__detectlinePerf/i);
  });

  it("when off there's no field in the result and the messages to the model are the same", async () => {
    const on = await run(true);
    const off = await run(false);
    assert.equal(off.result.performance, undefined);
    const norm = (s: string) => s.replace(/127\.0\.0\.1:\d+/g, "HOST");
    assert.deepEqual(off.seen.map(norm), on.seen.map(norm));
  });
});
