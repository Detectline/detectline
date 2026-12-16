/**
 * An agent stuck on the same action in the loop: real Chromium + a local server + a fake model. When the same
 * action is asked a third time from the same page state it isn't run or counted as a step (including A -> B
 * -> A loops); a model asking only for repeats in a row is stopped. Repeats that change the page each time
 * (increasing quantity) are allowed.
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
let base: string;

const PAGES: Record<string, string> = {
  "/": `<!doctype html><title>Shop</title><h1>Shop</h1>
    <button>Apply coupon</button>
    <p>Quantity: <span id="qty">1</span></p>
    <button onclick="document.getElementById('qty').textContent = Number(document.getElementById('qty').textContent) + 1">Add one</button>
    <a href="/cart">Cart</a>`,
  "/cart": `<!doctype html><title>Cart</title><h1>Cart</h1><a href="/">Back to shop</a>`,
};

before(async () => {
  server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    res.writeHead(PAGES[path] ? 200 : 404, { "content-type": "text/html; charset=utf-8" });
    res.end(PAGES[path] ?? "not found");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => new Promise<void>((r) => server.close(() => r())));

/** A fake model calling tools in order; on each call it stores the last user message sent to the model. */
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

async function run(calls: Call[]) {
  const seen: string[] = [];
  let trace: RunTrainingTrace | undefined;
  const result = await runFlow(
    {
      runId: crypto.randomUUID(),
      baseUrl: `${base}/`,
      flow: { name: "test", instructions: "Check the shop." },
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

const button = (name: string) => ({ name: "click", input: { role: "button", name } });
const link = (name: string) => ({ name: "click", input: { role: "link", name } });
const finish = { name: "finish", input: { passed: true, summary: "Works." } };
const SKIPPED = /^Skipped: you already did exactly this twice from this exact page state/;

describe("an agent stuck on the same action", { timeout: 120_000 }, () => {
  it("the same click from the same page doesn't run a third time, isn't a step and is marked in the trace", async () => {
    const coupon = button("Apply coupon");
    const { result, seen, trace } = await run([coupon, coupon, coupon, finish]);
    assert.equal(result.status, "passed");
    assert.doesNotMatch(seen[2]!, SKIPPED);
    assert.match(seen[3]!, SKIPPED);
    assert.deepEqual(
      result.steps.map((s) => s.action),
      ["click", "click", "finish"],
    );
    const repeated = trace.turns.filter((t) => t.repeatedAction);
    assert.equal(repeated.length, 1);
    assert.equal(repeated[0]!.kind, "model_step");
    assert.equal(repeated[0]!.decision?.name, "click");
    assert.match(repeated[0]!.toolResult?.text ?? "", SKIPPED);
  });

  it("A -> B -> A loops are caught too", async () => {
    const { result, seen } = await run([
      link("Cart"),
      link("Back to shop"),
      link("Cart"),
      link("Back to shop"),
      link("Cart"),
      finish,
    ]);
    assert.equal(result.status, "passed");
    for (const i of [1, 2, 3, 4]) assert.doesNotMatch(seen[i]!, SKIPPED);
    assert.match(seen[5]!, SKIPPED);
    assert.equal(result.steps.filter((s) => s.action === "click").length, 4);
  });

  it("a repeat that changes the page each time is allowed", async () => {
    const add = button("Add one");
    const { result, seen } = await run([add, add, add, add, finish]);
    assert.equal(result.status, "passed");
    assert.ok(seen.every((s) => !SKIPPED.test(s)));
    assert.equal(result.steps.filter((s) => s.action === "click").length, 4);
  });

  it("a model asking only for repeats in a row is stopped", async () => {
    const coupon = button("Apply coupon");
    const { result, trace } = await run([coupon, coupon, coupon, coupon, coupon, finish]);
    assert.equal(result.status, "error");
    assert.match(result.summary, /kept repeating the same actions and stopped before finishing\./);
    assert.deepEqual(
      result.steps.map((s) => s.action),
      ["click", "click", "repeating_checks"],
    );
    assert.equal(trace.turns.filter((t) => t.repeatedAction).length, 3);
  });
});
