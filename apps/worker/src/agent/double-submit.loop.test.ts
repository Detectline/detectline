/**
 * Double submission in the loop: real Chromium + a local server + a fake model.
 * - Passive: if a single click sends the order twice, the model sees it in the next observation and is
 *   reminded once at passed=true.
 * - Active (when on): at passed=true the last submit button is double-clicked in a clean browser; if the
 *   request goes twice the model is warned once. A button that locks produces no warning.
 */
import assert from "node:assert/strict";
import type Anthropic from "@anthropic-ai/sdk";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, it } from "node:test";
import type { RunTrainingTrace } from "@detectline/shared";

Object.assign(process.env, {
  ALLOW_PRIVATE_TARGETS: "true",
  HEADLESS: "true",
  AGENT_MAX_STEPS: "40",
  RUN_TIMEOUT_MS: "60000",
  STEP_CACHE_ENABLED: "false",
  TRAINING_TRACE_ENABLED: "true",
  TRAINING_TRACES_DIR: "",
  DOUBLE_SUBMIT_PROBE_ENABLED: "false",
});
const { runFlow } = await import("./loop");
type RunFlowOptions = NonNullable<Parameters<typeof runFlow>[3]>;
type Call = { name: string; input?: Record<string, unknown> };

let server: Server;
let base: string;
let orders = 0;

const send = `fetch('/api/order', { method: 'POST', body: '{"sku":"shirt"}' }).then(() => { document.querySelector('h1').textContent = 'Order received'; })`;

before(async () => {
  server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    if (path === "/api/order") {
      orders += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    const page = (body: string) => `<!doctype html><title>Shop</title><h1>Checkout</h1>${body}`;
    if (path === "/guarded") {
      // The button locks on the first click: a double click is a single order
      res.end(
        page(
          `<button onclick="this.disabled = true; ${send.replace(/"/g, "&quot;")}">Place order</button>`,
        ),
      );
      return;
    }
    if (path === "/double-bound") {
      res.end(
        page(`<button id="b">Place order</button><script>
          const b = document.getElementById('b');
          b.addEventListener('click', () => ${send});
          b.addEventListener('click', () => ${send});
        </script>`),
      );
      return;
    }
    if (path === "/browse") {
      res.end(page(`<a href="/browse">Products</a>`));
      return;
    }
    res.end(page(`<button onclick="${send.replace(/"/g, "&quot;")}">Place order</button>`));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

beforeEach(() => {
  orders = 0;
});
after(() => new Promise<void>((r) => server.close(() => r())));

/** A fake model calling tools in order; on each call it stores the text of the last user message. */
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
      usage: { input_tokens: 10, output_tokens: 5 },
    };
  }) as unknown as RunFlowOptions["decideFn"];
}

const order = { name: "click", input: { role: "button", name: "Place order" } };
const pass = { name: "finish", input: { passed: true, summary: "The order went through." } };
const fail = { name: "finish", input: { passed: false, summary: "A double click orders twice." } };

async function run(
  path: string,
  calls: Call[],
  extra: Partial<RunFlowOptions> = {},
  job: { doubleSubmitProbe?: boolean } = {},
) {
  const seen: string[] = [];
  let trace: RunTrainingTrace | undefined;
  const result = await runFlow(
    {
      runId: crypto.randomUUID(),
      baseUrl: `${base}${path}`,
      flow: { name: "checkout", instructions: "Place the order." },
      ...job,
    },
    undefined,
    undefined,
    {
      decideFn: model(calls, seen),
      reproCheck: false,
      onTrainingTrace: (t) => {
        trace = t;
      },
      ...extra,
    },
  );
  return { seen, trace: trace!, result };
}

describe("double submission in the loop", { timeout: 180_000 }, () => {
  it("a button that doesn't lock: a double click sends the order twice, the model is warned once", async () => {
    const { seen, trace, result } = await run("/", [order, pass, fail], {
      doubleSubmitProbe: true,
    });
    assert.ok(!seen[1]!.includes("Duplicate requests"), "one click, one order");
    assert.match(
      seen[2]!,
      /the button "Place order" was double-clicked.*POST \/api\/order was sent 2 times/s,
    );
    assert.equal(result.status, "failed");
    assert.equal(result.doubleSubmit?.status, "duplicated");
    assert.deepEqual(result.doubleSubmit?.target, { role: "button", name: "Place order" });
    assert.deepEqual(trace.doubleSubmit?.request, {
      method: "POST",
      path: "/api/order",
      count: 2,
    });
    // The run's own order + the probe's two orders
    assert.equal(orders, 3);
  });

  it("the project setting (RunJob.doubleSubmitProbe) turns on the probe", async () => {
    const { result } = await run("/", [order, pass, fail], {}, { doubleSubmitProbe: true });
    assert.equal(result.doubleSubmit?.status, "duplicated");
  });

  it("a button that locks: the probe is guarded, no warning", async () => {
    const { seen, result } = await run("/guarded", [order, pass], { doubleSubmitProbe: true });
    assert.equal(seen.length, 2);
    assert.equal(result.status, "passed");
    assert.equal(result.doubleSubmit?.status, "guarded");
    assert.equal(orders, 2);
  });

  it("off by default; not probed without a submit click", async () => {
    const off = await run("/", [order, pass]);
    assert.equal(off.result.status, "passed");
    assert.equal(off.result.doubleSubmit, undefined);
    assert.equal(orders, 1);

    const browse = await run(
      "/browse",
      [{ name: "click", input: { role: "link", name: "Products" } }, pass],
      { doubleSubmitProbe: true },
    );
    assert.equal(browse.result.status, "passed");
    assert.equal(browse.result.doubleSubmit, undefined);
  });

  it("passive: if a single click sends two orders the model sees it and is reminded at passed=true", async () => {
    const { seen, trace, result } = await run("/double-bound", [order, pass, pass]);
    assert.match(
      seen[1]!,
      /^Duplicate requests since your last action .*:\n- POST \/api\/order was sent 2 times at the same moment$/m,
    );
    assert.match(seen[2]!, /During the test one action sent the same request more than once/);
    assert.equal(result.status, "passed");
    assert.deepEqual(trace.turns[0]!.duplicateRequests, [
      { method: "POST", path: "/api/order", count: 2 },
    ]);
  });
});
