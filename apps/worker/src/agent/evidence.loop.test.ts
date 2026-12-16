/**
 * Evidence for a failed run in the loop: real Chromium + a local server + a fake model. Whether the bug rests
 * on a check / measurement or only on the model's narration is written to the result and trace; the run's
 * result and what the model sees don't change.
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
  STEP_CACHE_ENABLED: "false",
  TRAINING_TRACE_ENABLED: "true",
  TRAINING_TRACES_DIR: "",
  REPRO_CHECK_ENABLED: "false",
});
const { runFlow } = await import("./loop");
type RunFlowOptions = NonNullable<Parameters<typeof runFlow>[3]>;
type Call = { name: string; input?: Record<string, unknown> };

let server: Server;
let base: string;

before(async () => {
  server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    // /wrong: the total is wrong; the others are correct
    const total = path === "/wrong" ? "$99.00" : "$59.90";
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(
      `<!doctype html><title>Shop</title><h1>Shop</h1><button onclick="document.getElementById('total').textContent='Total: ${total}'">Add to cart</button><p id="total"></p>`,
    );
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
      usage: { input_tokens: 10, output_tokens: 5 },
    };
  }) as unknown as RunFlowOptions["decideFn"];
}

async function run(path: string, calls: Call[]) {
  const seen: string[] = [];
  let trace: RunTrainingTrace | undefined;
  const result = await runFlow(
    {
      runId: crypto.randomUUID(),
      baseUrl: `${base}${path}`,
      flow: { name: "cart", instructions: "Add the shirt and check the total." },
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
const assertTotal = { name: "assert_text", input: { text: "Total: $59.90" } };
const fail = { name: "finish", input: { passed: false, summary: "The total is wrong." } };
const pass = { name: "finish", input: { passed: true, summary: "The total is right." } };

describe("evidence for a failed run in the loop", { timeout: 120_000 }, () => {
  it("a bug without evidence: failed again after the warning, unproven + challenged; the result doesn't change", async () => {
    const { result, seen, trace } = await run("/", [add, fail, fail]);
    assert.equal(result.status, "failed");
    assert.deepEqual(result.evidence, {
      kinds: [],
      unproven: true,
      challenged: true,
      looked: false,
    });
    assert.deepEqual(trace.evidence, result.evidence);
    // The label doesn't go to the model (only the existing warning goes)
    for (const s of seen) assert.doesNotMatch(s, /unproven|failed_check|"looked"/);
  });

  it("a bug shown by a failed check: failed_check, not unproven", async () => {
    // At the first passed=false the model is sent back to the flow (finish-guard); the second is accepted
    const { result } = await run("/wrong", [add, assertTotal, fail, fail]);
    assert.equal(result.status, "failed");
    assert.deepEqual(result.evidence, {
      kinds: ["failed_check"],
      unproven: false,
      challenged: false,
      looked: false,
    });
  });

  it("no field on a passing run", async () => {
    const { result, trace } = await run("/", [add, assertTotal, pass]);
    assert.equal(result.status, "passed");
    assert.equal(result.evidence, undefined);
    assert.equal(trace.evidence, undefined);
  });
});
