/**
 * The device's effect on the loop: real Chromium + a local server + a fake model.
 */
import assert from "node:assert/strict";
import type Anthropic from "@anthropic-ai/sdk";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import type { RunDevice, RunTrainingTrace } from "@detectline/shared";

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

let server: Server;
let base: string;

before(async () => {
  server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    // A cart that overflows horizontally on a phone (fits on desktop)
    res.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1">
      <title>Shop</title></head><body><h1>Cart</h1><table style="width:640px"><tr><td>Linen shirt</td></tr></table></body></html>`);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});

after(() => new Promise<void>((r) => server.close(() => r())));

/** A fake model calling a single finish; stores the text of the first message sent to the model. */
function model(seen: string[], finishInput?: Record<string, unknown>): RunFlowOptions["decideFn"] {
  return (async (_system: string, messages: Anthropic.Messages.MessageParam[]) => {
    const first = messages[0]!.content;
    if (!seen.length && Array.isArray(first)) {
      seen.push(first.map((b) => (b.type === "text" ? b.text : "")).join("\n"));
    }
    return {
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "fake",
      stop_reason: "tool_use",
      stop_sequence: null,
      content: [
        {
          type: "tool_use",
          id: "toolu_1",
          name: "finish",
          input: finishInput ?? { passed: false, summary: "The cart is wider than the screen." },
        },
      ],
      usage: { input_tokens: 10, output_tokens: 5 },
    };
  }) as unknown as RunFlowOptions["decideFn"];
}

async function run(device?: RunDevice, finishInput?: Record<string, unknown>) {
  const seen: string[] = [];
  let trace: RunTrainingTrace | undefined;
  const result = await runFlow(
    {
      runId: crypto.randomUUID(),
      baseUrl: base,
      flow: { name: "cart", instructions: "Open the cart." },
      ...(device ? { device } : {}),
    },
    undefined,
    undefined,
    {
      decideFn: model(seen, finishInput),
      onTrainingTrace: (t) => {
        trace = t;
      },
    },
  );
  return { prompt: seen[0] ?? "", trace: trace!, result };
}

describe("device in the loop", { timeout: 120_000 }, () => {
  it("mobile run: the device note and the overflow line go to the model, the device is written to the trace", async () => {
    const { prompt, trace } = await run("galaxy_s24");
    assert.match(prompt, /Device: Samsung Galaxy S24 mobile phone, 360x780 touch screen\./);
    assert.match(prompt, /Layout: the page is \d+px wide but the screen is 360px/);
    assert.equal(trace.device, "galaxy_s24");
    // The page view in the trace is the same as what the model saw (including the overflow line)
    assert.match(trace.initialStaticContext, /Device: Samsung Galaxy S24/);
  });

  it("the Layout line (the worker's measurement) can't be evidence for a learned fact; the page's own text can", async () => {
    const { result } = await run("galaxy_s24", {
      passed: true,
      summary: "Cart opened.",
      discovered_facts: [
        { fact: "The cart page is wider than phones", evidence: "users must scroll sideways" },
        { fact: "The cart page lists the Linen shirt", evidence: "Linen shirt" },
      ],
    });
    const facts = result.discoveredContext?.facts ?? [];
    assert.ok(!facts.some((f) => /wider/i.test(f)), "no fact should be learned from the overflow line");
    assert.ok(
      facts.some((f) => /Linen shirt/.test(f)),
      "the page's own text must be usable as evidence",
    );
    assert.equal(result.discoveredContext?.droppedFacts, 1);
  });

  it("without a device, desktop: no device note or overflow line in the prompt", async () => {
    const { prompt, trace } = await run();
    assert.ok(!prompt.includes("Device:"));
    assert.ok(!prompt.includes("Layout:"));
    assert.equal(trace.device, "desktop");
  });
});
