/**
 * The site's rate limit (HTTP 429) in the loop: real Chromium + a local server + a fake model. On a 429
 * the worker waits for Retry-After and leaves the model a note; if the limit passes the run continues.
 * If it persists the run stays unfinished as "hit the rate limit" (failed if problems were found). 429s
 * from another origin don't count.
 */
import assert from "node:assert/strict";
import type Anthropic from "@anthropic-ai/sdk";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import type { RunTrainingTrace } from "@detectline/shared";

Object.assign(process.env, {
  ALLOW_PRIVATE_TARGETS: "true",
  HEADLESS: "true",
  AGENT_MAX_STEPS: "40",
  RUN_TIMEOUT_MS: "60000",
  STEP_CACHE_ENABLED: "false",
  TRAINING_TRACE_ENABLED: "true",
  TRAINING_TRACES_DIR: "",
});
const { runFlow } = await import("./loop");
type RunFlowOptions = NonNullable<Parameters<typeof runFlow>[3]>;
type Call = { name: string; input?: Record<string, unknown> };

let server: Server;
let port: number;
let base: string;
// /api/add returns 429 on the first request, then 200 (a temporary limit)
let addCalls = 0;

const page = (script: string) => `<!doctype html><title>Shop</title><h1>Shop</h1>
  <p id="status">Cart empty</p>
  <button onclick="${script}">Add to cart</button>`;

before(async () => {
  server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    if (path === "/api/add") {
      addCalls++;
      if (addCalls === 1) {
        res.writeHead(429, { "retry-after": "1" });
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
      return;
    }
    if (path === "/api/hot") {
      res.writeHead(429, { "retry-after": "1" });
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    if (path === "/flaky") {
      res.end(
        page(
          "fetch('/api/add', { method: 'POST' }).then((r) => { if (r.ok) document.getElementById('status').textContent = 'Added'; })",
        ),
      );
      return;
    }
    if (path === "/hot") {
      res.end(page("fetch('/api/hot', { method: 'POST' })"));
      return;
    }
    if (path === "/elsewhere") {
      // Another origin (localhost ≠ 127.0.0.1): not the customer's site, doesn't count
      res.end(page(`fetch('http://localhost:${port}/api/hot', { mode: 'no-cors' })`));
      return;
    }
    res.end("not found");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as AddressInfo).port;
  base = `http://127.0.0.1:${port}`;
});

after(() => new Promise<void>((r) => server.close(() => r())));

/** A fake model that calls tools in order; keeps the last user message sent to the model on each call. */
function model(calls: Call[], seen: string[]): RunFlowOptions["decideFn"] {
  let n = 0;
  return (async (_system: string, messages: Anthropic.Messages.MessageParam[]) => {
    const last = messages[messages.length - 1]!.content;
    seen.push(
      Array.isArray(last)
        ? last
            .map((b) =>
              b.type === "text" ? b.text : b.type === "tool_result" ? String(b.content) : "",
            )
            .join("\n")
        : String(last),
    );
    const call = calls[n++];
    if (!call) throw new Error("Fake model: the scenario ran out");
    return {
      id: `msg_${n}`,
      type: "message",
      role: "assistant",
      model: "fake",
      stop_reason: "tool_use",
      stop_sequence: null,
      content: [{ type: "tool_use", id: `toolu_${n}`, name: call.name, input: call.input ?? {} }],
      usage: {
        input_tokens: 10,
        output_tokens: 5,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
    };
  }) as unknown as RunFlowOptions["decideFn"];
}

async function run(calls: Call[], path: string) {
  const seen: string[] = [];
  let trace: RunTrainingTrace | undefined;
  const result = await runFlow(
    {
      runId: crypto.randomUUID(),
      baseUrl: `${base}${path}`,
      flow: { name: "test", instructions: "Add a product to the cart." },
    },
    undefined,
    undefined,
    {
      decideFn: model(calls, seen),
      onTrainingTrace: (t) => {
        trace = t;
      },
    },
  );
  return { result, seen, trace: trace! };
}

const add = { name: "click", input: { role: "button", name: "Add to cart" } };
const NOTE =
  /HTTP 429 \(Too Many Requests\) to POST \/api\/(add|hot)\. This is the site's rate limit/;

describe("rate limit (429)", { timeout: 120_000 }, () => {
  it("temporary limit: the worker waits, a note goes to the model, the retrying model passes", async () => {
    addCalls = 0;
    const started = Date.now();
    const { result, seen, trace } = await run(
      [
        add,
        add,
        { name: "assert_text", input: { text: "Added" } },
        { name: "finish", input: { passed: true, summary: "Added to cart." } },
      ],
      "/flaky",
    );
    assert.equal(result.status, "passed");
    assert.equal(result.incomplete, undefined);
    assert.ok(Date.now() - started >= 1000, "must wait for Retry-After");
    // The note only in the observation after the 429
    assert.doesNotMatch(seen[0]!, NOTE);
    assert.match(seen[1]!, NOTE);
    assert.match(seen[1]!, /Detectline waited 1 s/);
    assert.doesNotMatch(seen[2]!, NOTE);
    const turns = trace.turns.filter((t) => t.rateLimit);
    assert.equal(turns.length, 1);
    assert.deepEqual(turns[0]!.rateLimit, {
      hits: [{ method: "POST", path: "/api/add", retryAfterMs: 1000 }],
      waitedMs: 1000,
    });
    assert.match(turns[0]!.rateLimitNote!, NOTE);
  });

  it("persistent limit: after three actions in a row the run is unfinished, the model isn't called again", async () => {
    const { result, seen, trace } = await run([add, add, add], "/hot");
    // Unfinished: not failed; the api records `incomplete`
    assert.equal(result.status, "error");
    assert.deepEqual(result.incomplete, { reason: "rate_limited", path: "/api/hot" });
    assert.match(
      result.summary,
      /^The test stopped at the site's rate limit \(HTTP 429\) on \/api\/hot\. No problems were found/,
    );
    assert.equal(seen.length, 3);
    assert.equal(trace.outcome.incomplete?.reason, "rate_limited");
    assert.equal(trace.turns.filter((t) => t.rateLimit).length, 3);
  });

  it("a model stuck at the limit saying passed=false without evidence: unfinished, not the site's problem", async () => {
    const { result } = await run(
      [add, { name: "finish", input: { passed: false, summary: "Add to cart is broken." } }],
      "/hot",
    );
    assert.equal(result.status, "error");
    assert.deepEqual(result.incomplete, { reason: "rate_limited", path: "/api/hot" });
    assert.doesNotMatch(result.summary, /broken/);
  });

  it("if problems were found, failed when the limit persists, problems first", async () => {
    const { result } = await run(
      [{ name: "assert_text", input: { text: "Free shipping" } }, add, add, add],
      "/hot",
    );
    assert.equal(result.status, "failed");
    assert.equal(result.incomplete, undefined);
    assert.match(result.summary, /^Problems found: .*rate limit \(HTTP 429/);
  });

  it("429s from another origin don't count", async () => {
    const { result, seen, trace } = await run(
      [add, { name: "finish", input: { passed: true, summary: "Works." } }],
      "/elsewhere",
    );
    assert.equal(result.status, "passed");
    assert.ok(seen.every((s) => !NOTE.test(s)));
    assert.ok(trace.turns.every((t) => !t.rateLimit));
  });
});
