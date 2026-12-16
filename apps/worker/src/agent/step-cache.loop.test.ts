/**
 * The step cache in the loop (real MemoryStepCache): real Chromium + a local server + a fake model. The
 * record is replayed after two consistent passing runs in a row; if the page changed or the target is
 * missing the step isn't replayed and the model takes over; HIT / MISS, the reason and the estimated tokens
 * saved are written to the result and trace.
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
  AGENT_MAX_STEPS: "20",
  RUN_TIMEOUT_MS: "60000",
  STEP_CACHE_ENABLED: "true",
  TRAINING_TRACE_ENABLED: "true",
  TRAINING_TRACES_DIR: "",
});
const { runFlow } = await import("./loop");
const { MemoryStepCache } = await import("../cache/step-cache");
type RunFlowOptions = NonNullable<Parameters<typeof runFlow>[3]>;
type Call = { name: string; input?: Record<string, unknown> };

let server: Server;
let base: string;
// The site's state: where the cart link goes, what the payment button is called
let cartPath = "/cart";
let checkoutName = "Checkout";

before(async () => {
  server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    if (path === "/") {
      return res.end(
        `<!doctype html><title>Shop</title><h1>Shop</h1><a href="${cartPath}">Cart</a>`,
      );
    }
    res.end(`<!doctype html><title>Cart</title><h1>Cart</h1><p id="s">Pending</p>
      <button onclick="document.getElementById('s').textContent = 'Order placed'">${checkoutName}</button>`);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => new Promise<void>((r) => server.close(() => r())));

function model(calls: Call[], seen: string[]): RunFlowOptions["decideFn"] {
  let n = 0;
  return (async (_system: string, messages: Anthropic.Messages.MessageParam[]) => {
    seen.push(JSON.stringify(messages));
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
        input_tokens: 100,
        output_tokens: 20,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
    };
  }) as unknown as RunFlowOptions["decideFn"];
}

async function run(calls: Call[], stepCache: InstanceType<typeof MemoryStepCache>) {
  const seen: string[] = [];
  let trace: RunTrainingTrace | undefined;
  const result = await runFlow(
    {
      runId: crypto.randomUUID(),
      baseUrl: base,
      flow: { name: "checkout", instructions: "Place an order from the cart." },
    },
    undefined,
    undefined,
    {
      decideFn: model(calls, seen),
      stepCache,
      onTrainingTrace: (t) => {
        trace = t;
      },
    },
  );
  return { result, seen, trace: trace! };
}

const cart = { name: "click", input: { role: "link", name: "Cart" } };
const checkout = (name = "Checkout") => ({ name: "click", input: { role: "button", name } });
const placed = { name: "assert_text", input: { text: "Order placed" } };
const pass = { name: "finish", input: { passed: true, summary: "Order placed." } };
const full = [cart, checkout(), placed, pass];

describe("step cache: validation, page check, report", { timeout: 120_000 }, () => {
  it("HIT after two consistent runs; the estimated tokens saved in the result and trace", async () => {
    cartPath = "/cart";
    checkoutName = "Checkout";
    const cache = new MemoryStepCache();
    const first = await run(full, cache);
    assert.deepEqual(first.result.stepCache, {
      status: "miss",
      reason: "no_entry",
      cachedSteps: 0,
      replayedSteps: 0,
    });
    const second = await run(full, cache);
    assert.deepEqual(second.result.stepCache, {
      status: "miss",
      reason: "unconfirmed",
      passes: 1,
      cachedSteps: 0,
      replayedSteps: 0,
    });
    // Third run: the model only gives finish
    const third = await run([pass], cache);
    assert.equal(third.result.status, "passed");
    assert.deepEqual(third.result.stepCache, {
      status: "hit",
      passes: 2,
      cachedSteps: 3,
      replayedSteps: 3,
      // a single model call: 100 + 20 tokens
      estimatedSavedTokens: 360,
    });
    assert.deepEqual(third.trace.outcome.stepCache, third.result.stepCache);
    assert.equal(third.trace.turns.filter((t) => t.kind === "step_cache").length, 3);
  });

  it("if the page changed the step isn't replayed, the model takes over with the reason", async () => {
    cartPath = "/cart";
    checkoutName = "Checkout";
    const cache = new MemoryStepCache();
    await run(full, cache);
    await run(full, cache);
    cartPath = "/basket";
    const { result, seen } = await run([checkout(), placed, pass], cache);
    assert.equal(result.status, "passed");
    assert.equal(result.stepCache?.status, "partial");
    assert.equal(result.stepCache?.reason, "page_changed");
    assert.equal(result.stepCache?.replayedSteps, 1);
    assert.match(
      seen[0]!,
      /Cached step 1 \(click\) was not replayed: the recorded run took it on \/cart, but the current page is \/basket/,
    );
  });

  it("if the target isn't on the page the model takes over without waiting for a timeout", async () => {
    cartPath = "/cart";
    checkoutName = "Checkout";
    const cache = new MemoryStepCache();
    await run(full, cache);
    await run(full, cache);
    checkoutName = "Pay now";
    const started = Date.now();
    const { result, seen } = await run([checkout("Pay now"), placed, pass], cache);
    assert.equal(result.status, "passed");
    assert.equal(result.stepCache?.reason, "target_missing");
    assert.equal(result.stepCache?.replayedSteps, 1);
    assert.match(seen[0]!, /its target \(button \\"Checkout\\"\) is not on the page now/);
    // No failed step from the cache (10 s click timeout)
    assert.ok(!result.steps.some((s) => !s.ok));
    assert.ok(Date.now() - started < 9_000);
  });
});
