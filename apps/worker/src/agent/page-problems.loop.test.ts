/**
 * The effect of page problems on the loop: real Chromium + a local server + a fake model.
 * Problems are shown to the model, reminded once before passed=true and written to the trace.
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

before(async () => {
  server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    if (path === "/api/cart") {
      // A slow server: the fake model decides instantly, so if requests still running after the action
      // weren't awaited the error would go to the wrong turn or arrive after finish
      setTimeout(() => {
        res.writeHead(500);
        res.end("database down");
      }, 400);
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    if (path === "/broken") {
      // The site's own code throws at opening; the page still looks normal
      res.end(
        `<!doctype html><title>Shop</title><h1>Shop</h1><script>window.cart.items.push(1)</script>`,
      );
      return;
    }
    // "Add to cart" returns 500 on the server but the page doesn't show it
    res.end(`<!doctype html><title>Shop</title><h1>Linen shirt</h1>
      <button onclick="fetch('/api/cart', { method: 'POST' })">Add to cart</button>`);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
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

const job = (path = "/") => ({
  runId: crypto.randomUUID(),
  baseUrl: `${base}${path}`,
  flow: { name: "test", instructions: "Add the shirt to the cart." },
});

const click = { name: "click", input: { role: "button", name: "Add to cart" } };
const finish = (passed: boolean) => ({
  name: "finish",
  input: { passed, summary: passed ? "Looks fine." : "Adding to cart fails on the server." },
});

describe("page problems in the loop", { timeout: 120_000 }, () => {
  it("a server error is shown to the model, reminded once before passed=true, written to the trace", async () => {
    const seen: string[] = [];
    let trace: RunTrainingTrace | undefined;
    const result = await runFlow(job(), undefined, undefined, {
      decideFn: model([click, finish(true), finish(true)], seen),
      onTrainingTrace: (t) => {
        trace = t;
      },
    });

    // After the click the model sees the error
    assert.ok(!seen[0]!.includes("Page problems"), "no problems at the opening");
    assert.match(
      seen[1]!,
      /Page problems since your last action:\n- Server error: POST \/api\/cart returned 500/,
    );
    // The first passed=true is reminded; if the model is sure and says passed=true again it's accepted
    assert.match(
      seen[2]!,
      /The site under test produced these errors.*POST \/api\/cart returned 500/s,
    );
    assert.equal(result.status, "passed");

    assert.ok(trace);
    assert.deepEqual(
      trace.turns.map((t) => t.kind),
      ["model_step", "finish_challenge", "finish"],
    );
    assert.deepEqual(trace.turns[0]!.pageProblems, [
      {
        kind: "server_error",
        message: "POST /api/cart returned 500",
        method: "POST",
        path: "/api/cart",
        status: 500,
      },
    ]);
  });

  it("if the model says passed=false after the reminder the run ends failed", async () => {
    const seen: string[] = [];
    const result = await runFlow(job(), undefined, undefined, {
      collectTrainingTrace: false,
      decideFn: model([click, finish(true), finish(false)], seen),
    });
    assert.equal(result.status, "failed");
    assert.match(result.summary, /fails on the server/);
  });

  it("no extra reminder if the model already says passed=false", async () => {
    const seen: string[] = [];
    const result = await runFlow(job(), undefined, undefined, {
      collectTrainingTrace: false,
      decideFn: model([click, finish(false)], seen),
    });
    assert.equal(result.status, "failed");
    assert.equal(seen.length, 2);
  });

  it("a JS error at opening is shown in the first message and stays in the trace as initialPageProblems", async () => {
    const seen: string[] = [];
    let trace: RunTrainingTrace | undefined;
    await runFlow(job("/broken"), undefined, undefined, {
      decideFn: model([finish(false)], seen),
      onTrainingTrace: (t) => {
        trace = t;
      },
    });
    assert.match(seen[0]!, /- JavaScript error: TypeError: Cannot read properties of undefined/);
    assert.ok(trace);
    assert.equal(trace.initialPageProblems?.[0]?.kind, "js_error");
  });
});
