/**
 * Accessibility findings in the loop: real Chromium + a local server + a fake model. Unnamed controls are
 * reminded once only at passed=true, not every turn, and written to the trace; nothing changes on a page
 * without findings.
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

let server: Server;
let base: string;

before(async () => {
  server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    if (path === "/unnamed") {
      // The delete button is only an icon; the coupon field has no label
      res.end(`<!doctype html><title>Cart</title><h1>Cart</h1><p>Linen shirt $45.00</p>
        <button><svg width="12" height="12"></svg></button>
        <input name="coupon"> <button>Apply</button>`);
      return;
    }
    res.end(`<!doctype html><title>Cart</title><h1>Cart</h1><p>Linen shirt $45.00</p>
      <button aria-label="Remove Linen shirt"><svg width="12" height="12"></svg></button>
      <label>Coupon <input name="coupon"></label> <button>Apply</button>`);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => new Promise<void>((r) => server.close(() => r())));

/** A fake model calling finish in order; on each call it stores the text of the last user message. */
function model(finishes: boolean[], seen: string[]): RunFlowOptions["decideFn"] {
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
    const passed = finishes[n++];
    if (passed === undefined) throw new Error("Fake model: the scenario ran out");
    return {
      id: `msg_${n}`,
      type: "message",
      role: "assistant",
      model: "fake",
      stop_reason: "tool_use",
      stop_sequence: null,
      content: [
        {
          type: "tool_use",
          id: `toolu_${n}`,
          name: "finish",
          input: {
            passed,
            summary: passed ? "The cart works." : "The remove button has no accessible name.",
          },
        },
      ],
      usage: { input_tokens: 10, output_tokens: 5 },
    };
  }) as unknown as RunFlowOptions["decideFn"];
}

async function run(path: string, finishes: boolean[]) {
  const seen: string[] = [];
  let trace: RunTrainingTrace | undefined;
  const result = await runFlow(
    {
      runId: crypto.randomUUID(),
      baseUrl: `${base}${path}`,
      flow: { name: "cart", instructions: "Check the cart." },
    },
    undefined,
    undefined,
    {
      decideFn: model(finishes, seen),
      reproCheck: false,
      onTrainingTrace: (t) => {
        trace = t;
      },
    },
  );
  return { seen, trace: trace!, result };
}

describe("accessibility findings in the loop", { timeout: 120_000 }, () => {
  it("unnamed controls don't change the result: no reminder, written to the result and trace", async () => {
    const { seen, trace, result } = await run("/unnamed", [true]);
    assert.equal(seen.length, 1);
    assert.ok(!seen[0]!.includes("accessibility problems"));
    assert.equal(result.status, "passed");
    const expected = [
      ["/unnamed", "button", 1],
      ["/unnamed", "textbox", 1],
    ];
    assert.deepEqual(
      trace.accessibilityFindings?.map((f) => [f.path, f.role, f.count]),
      expected,
    );
    assert.deepEqual(
      result.accessibility?.map((f) => [f.path, f.role, f.count]),
      expected,
    );
  });

  it("labeled page: no warning, no field in the trace", async () => {
    const { seen, trace, result } = await run("/", [true]);
    assert.equal(seen.length, 1);
    assert.equal(result.status, "passed");
    assert.equal(trace.accessibilityFindings, undefined);
    assert.equal(result.accessibility, undefined);
  });
});
