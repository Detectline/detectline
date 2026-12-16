/**
 * Reproducing the problem found: real Chromium + local server + fake model. A failed run is replayed in
 * a clean browser without asking the model; the result doesn't change the run's result.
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
  REPRO_CHECK_ENABLED: "true",
});
const { runFlow } = await import("./loop");
type RunFlowOptions = NonNullable<Parameters<typeof runFlow>[3]>;
type Call = { name: string; input?: Record<string, unknown> };

let server: Server;
let base: string;
// Request count per page: the flaky problem and the one-time button are built with this
const hits = new Map<string, number>();

before(async () => {
  server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    const n = (hits.get(path) ?? 0) + 1;
    hits.set(path, n);
    if (path === "/api/cart") {
      res.writeHead(500);
      res.end("database down");
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    const page = (body: string) => `<!doctype html><title>Shop</title><h1>Shop</h1>${body}`;
    const addButton = `<button onclick="document.getElementById('total').textContent='Total: $59.90'">Add to cart</button><p id="total"></p>`;
    if (path === "/flaky") {
      // Wrong total only on the first open
      res.end(
        n === 1
          ? page(
              `<button onclick="document.getElementById('total').textContent='Total: $99.00'">Add to cart</button><p id="total"></p>`,
            )
          : page(addButton),
      );
      return;
    }
    if (path === "/once") {
      // The button is only there on the first open: the action doesn't work on the retry
      res.end(n === 1 ? page(`<button>Start</button>`) : page(`<p>Closed</p>`));
      return;
    }
    if (path === "/white-total") {
      // Visual bug: the total is white on white (no check fails, the measurement is evidence)
      res.end(page(`<p style="color:#fff">Total: $59.90</p>`));
      return;
    }
    if (path === "/white-once") {
      // Visual bug only on the first open: readable on the retry
      res.end(page(n === 1 ? `<p style="color:#fff">Total: $59.90</p>` : `<p>Total: $59.90</p>`));
      return;
    }
    if (path === "/hidden-checkout") {
      // The checkout link is on the page but hidden (like the phone bug): the agent can only describe it
      res.end(
        page(`<p>Total: $59.90</p><a href="/checkout" style="display:none">Go to checkout</a>`),
      );
      return;
    }
    if (path === "/hidden-once") {
      // The link is hidden only on the first open: visible and clickable on the retry
      const style = n === 1 ? ` style="display:none"` : "";
      res.end(page(`<p>Total: $59.90</p><a href="/checkout"${style}>Go to checkout</a>`));
      return;
    }
    if (path === "/server-error") {
      res.end(
        page(`<button onclick="fetch('/api/cart', { method: 'POST' })">Add to cart</button>`),
      );
      return;
    }
    // Persistent bug: the total is always wrong
    res.end(
      page(
        `<button onclick="document.getElementById('total').textContent='Total: $99.00'">Add to cart</button><p id="total"></p>`,
      ),
    );
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

beforeEach(() => hits.clear());
after(() => new Promise<void>((r) => server.close(() => r())));

/** A fake model that calls tools in order. */
function model(calls: Call[]): RunFlowOptions["decideFn"] {
  let n = 0;
  return (async (_system: string, _messages: Anthropic.Messages.MessageParam[]) => {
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

const add = { name: "click", input: { role: "button", name: "Add to cart" } };
const assertTotal = { name: "assert_text", input: { text: "Total: $59.90" } };
const fail = { name: "finish", input: { passed: false, summary: "The total is wrong." } };
const pass = { name: "finish", input: { passed: true, summary: "All good." } };

async function run(path: string, calls: Call[], extra: Partial<RunFlowOptions> = {}) {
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
      decideFn: model(calls),
      onTrainingTrace: (t) => {
        trace = t;
      },
      ...extra,
    },
  );
  return { result, trace: trace! };
}

describe("reproduction in the loop", { timeout: 180_000 }, () => {
  it("persistent bug: shows up again in a clean browser (reproduced), written to the report and trace", async () => {
    // On the first passed=false the model is told to keep going (finish-guard); the second is accepted
    const { result, trace } = await run("/", [add, assertTotal, fail, fail]);
    assert.equal(result.status, "failed");
    assert.equal(result.reproduction?.status, "reproduced");
    assert.deepEqual(result.reproduction?.checks, [
      { step: 1, action: "assert_text", failedAgain: true },
    ]);
    assert.equal(result.reproduction?.replayedSteps, 2);
    assert.deepEqual(trace.reproduction, result.reproduction);
    // The retry produces no steps and doesn't ask the model
    assert.deepEqual(
      result.steps.map((s) => s.action),
      ["click", "assert_text", "finish"],
    );
  });

  it("flaky bug: doesn't show up on the retry (not_reproduced) but the run is still failed", async () => {
    const { result } = await run("/flaky", [add, assertTotal, fail, fail]);
    assert.equal(result.status, "failed");
    assert.equal(result.reproduction?.status, "not_reproduced");
    assert.equal(result.reproduction?.checks[0]?.failedAgain, false);
  });

  it("an action that doesn't work on the retry: no verdict (inconclusive, action_failed)", async () => {
    const { result } = await run("/once", [
      { name: "click", input: { role: "button", name: "Start" } },
      { name: "assert_text", input: { text: "Welcome" } },
      fail,
      fail,
    ]);
    assert.equal(result.status, "failed");
    assert.equal(result.reproduction?.status, "inconclusive");
    assert.equal(result.reproduction?.reason, "action_failed");
  });

  it("a server error is evidence: seen again on the retry", async () => {
    const { result } = await run("/server-error", [add, fail]);
    assert.equal(result.status, "failed");
    assert.equal(result.reproduction?.status, "reproduced");
    assert.deepEqual(result.reproduction?.pageProblems, { original: 1, seenAgain: 1 });
  });

  it("a visual problem is evidence: reproduced if measured again in a clean browser, not_reproduced otherwise", async () => {
    const white = { name: "finish", input: { passed: false, summary: "The total is invisible." } };
    const again = await run("/white-total", [white]);
    assert.equal(again.result.reproduction?.status, "reproduced");
    assert.deepEqual(again.result.reproduction?.visualFindings, { original: 1, seenAgain: 1 });
    const once = await run("/white-once", [white]);
    assert.equal(once.result.reproduction?.status, "not_reproduced");
    assert.deepEqual(once.result.reproduction?.visualFindings, { original: 1, seenAgain: 0 });
  });

  it("an unusable control is evidence: reproduced if the hidden link is still hidden on the retry", async () => {
    // The agent can't click the link and only describes the problem: no check fails
    const checkout = { name: "click", input: { role: "link", name: "Checkout" } };
    const missing = {
      name: "finish",
      input: { passed: false, summary: "There is no Checkout link on the cart page." },
    };
    const { result, trace } = await run("/hidden-checkout", [checkout, missing, missing]);
    assert.equal(result.status, "failed");
    assert.equal(result.reproduction?.status, "reproduced");
    assert.deepEqual(result.reproduction?.controls, { original: 1, seenAgain: 1 });
    const finding = {
      step: 0,
      action: "click",
      role: "link",
      name: "Checkout",
      path: "/hidden-checkout",
      reason: "hidden",
      detail: "display: none",
    };
    assert.deepEqual(result.controlFindings, [finding]);
    assert.deepEqual(trace.controlFindings, [finding]);
    // The model doesn't see the measurement: the tool result is Playwright's own error
    assert.doesNotMatch(result.steps[0]?.detail ?? "", /display: none|hidden/);
  });

  it("an unusable control only on the first open: clicked on the retry (not_reproduced)", async () => {
    const checkout = { name: "click", input: { role: "link", name: "Checkout" } };
    const missing = {
      name: "finish",
      input: { passed: false, summary: "There is no Checkout link on the cart page." },
    };
    const { result } = await run("/hidden-once", [checkout, missing, missing]);
    assert.equal(result.status, "failed");
    assert.equal(result.reproduction?.status, "not_reproduced");
    assert.deepEqual(result.reproduction?.controls, { original: 1, seenAgain: 0 });
  });

  it("a run ending at the step limit is retried too", async () => {
    // The model looks at the screen and asks for the same check without reaching finish: the check is
    // skipped but the look in between doesn't count as a skip in a row, so the test runs to the step limit
    const look = { name: "look", input: { reason: "check" } };
    const calls = [
      add,
      assertTotal,
      ...Array.from({ length: 40 }, () => [look, assertTotal]).flat(),
    ];
    const { result } = await run("/", calls);
    assert.equal(result.status, "failed");
    assert.equal(result.steps.at(-1)?.action, "max_steps");
    assert.equal(result.reproduction?.status, "reproduced");
  });

  it("retried also when a model repeating the same check is stopped", async () => {
    // Repeats are skipped; after 6 skips in a row the test ends with the problem found
    const calls = [add, assertTotal, ...Array.from({ length: 40 }, () => assertTotal)];
    const { result } = await run("/", calls);
    assert.equal(result.status, "failed");
    assert.equal(result.steps.at(-1)?.action, "repeating_checks");
    assert.equal(result.reproduction?.status, "reproduced");
  });

  it("no retry for a passing run or when off", async () => {
    const passed = await run("/flaky", [pass]);
    assert.equal(passed.result.status, "passed");
    assert.equal(passed.result.reproduction, undefined);
    assert.equal(passed.trace.reproduction, undefined);

    const off = await run("/", [add, assertTotal, fail, fail], { reproCheck: false });
    assert.equal(off.result.status, "failed");
    assert.equal(off.result.reproduction, undefined);
  });
});
