/**
 * Base environment comparison: real Chromium + two local servers (the PR's preview and the base
 * branch's preview) + a fake model. A problem reproduced on the preview is looked for on the base
 * address without asking the model; the result doesn't change the run's result, it goes to the report and trace.
 */
import assert from "node:assert/strict";
import type Anthropic from "@anthropic-ai/sdk";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, it } from "node:test";
import type { RunReproduction, RunTrainingTrace } from "@detectline/shared";

Object.assign(process.env, {
  ALLOW_PRIVATE_TARGETS: "true",
  HEADLESS: "true",
  AGENT_MAX_STEPS: "40",
  RUN_TIMEOUT_MS: "60000",
  STEP_CACHE_ENABLED: "false",
  TRAINING_TRACE_ENABLED: "true",
  TRAINING_TRACES_DIR: "",
  REPRO_CHECK_ENABLED: "true",
  BASELINE_COMPARE_ENABLED: "true",
});
const { runFlow } = await import("./loop");
const { compareBaseline, rebaseCalls } = await import("./baseline");
type RunFlowOptions = NonNullable<Parameters<typeof runFlow>[3]>;
type Call = { name: string; input?: Record<string, unknown> };

const page = (body: string) => `<!doctype html><title>Shop</title><h1>Shop</h1>${body}`;
const cart = (total: string) =>
  page(
    `<button onclick="document.getElementById('total').textContent='Total: ${total}'">Add to cart</button><p id="total"></p>`,
  );

// Request count per page (PR side): the flaky problem is built with this
const hits = new Map<string, number>();
// Requests to the base server: stays empty if no comparison was made
const baseHits: string[] = [];

/** The PR's preview: the wrong total ($99.00) everywhere */
function prSite(path: string): string {
  const n = (hits.get(path) ?? 0) + 1;
  hits.set(path, n);
  if (path === "/flaky") return n === 1 ? cart("$99.00") : cart("$59.90");
  return cart("$99.00");
}

/** The base branch's preview */
function baseSite(path: string): string {
  baseHits.push(path);
  // The problem existed before the PR too
  if (path === "/old-bug" || path === "/shop/old-bug") return cart("$99.00");
  // A page the PR added: no button on base
  if (path === "/new-page") return page(`<p>Coming soon</p>`);
  // Correct total elsewhere: the PR introduced the problem
  return cart("$59.90");
}

let prServer: Server;
let baseServer: Server;
let pr: string;
let baseOrigin: string;

const listen = async (handler: (path: string) => string): Promise<[Server, string]> => {
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(handler(path));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return [server, `http://127.0.0.1:${(server.address() as AddressInfo).port}`];
};

before(async () => {
  [prServer, pr] = await listen(prSite);
  [baseServer, baseOrigin] = await listen(baseSite);
});

beforeEach(() => {
  hits.clear();
  baseHits.length = 0;
});

after(async () => {
  await new Promise<void>((r) => prServer.close(() => r()));
  await new Promise<void>((r) => baseServer.close(() => r()));
});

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
// On the first passed=false the model is told to keep going (finish-guard); the second is accepted
const failing = [add, assertTotal, fail, fail];

async function run(
  path: string,
  calls: Call[],
  baselineUrl: string | undefined,
  extra: Partial<RunFlowOptions> = {},
) {
  let trace: RunTrainingTrace | undefined;
  const result = await runFlow(
    {
      runId: crypto.randomUUID(),
      baseUrl: `${pr}${path}`,
      flow: { name: "cart", instructions: "Add the shirt and check the total." },
      ...(baselineUrl ? { baselineUrl } : {}),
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

describe("base environment comparison in the loop", { timeout: 240_000 }, () => {
  it("the problem exists on base too: preexisting; the run is still failed, written to the report and trace", async () => {
    const { result, trace } = await run("/old-bug", failing, `${baseOrigin}/old-bug`);
    assert.equal(result.status, "failed");
    assert.equal(result.reproduction?.status, "reproduced");
    assert.equal(result.baseline?.status, "preexisting");
    assert.equal(result.baseline?.replay?.status, "reproduced");
    assert.deepEqual(result.baseline?.replay?.checks, [
      { step: 1, action: "assert_text", failedAgain: true },
    ]);
    assert.deepEqual(trace.baseline, result.baseline);
    // The comparison produces no steps and doesn't ask the model
    assert.deepEqual(
      result.steps.map((s) => s.action),
      ["click", "assert_text", "finish"],
    );
  });

  it("the problem only on the PR: introduced", async () => {
    const { result } = await run("/new-bug", failing, `${baseOrigin}/new-bug`);
    assert.equal(result.status, "failed");
    assert.equal(result.baseline?.status, "introduced");
    assert.equal(result.baseline?.replay?.checks[0]?.failedAgain, false);
  });

  it("the preview address in goto is moved to the base address", async () => {
    const { result } = await run(
      "/",
      [{ name: "goto", input: { url: `${pr}/shop/old-bug` } }, ...failing],
      baseOrigin,
    );
    assert.equal(result.baseline?.status, "preexisting");
    assert.ok(baseHits.includes("/shop/old-bug"), baseHits.join(","));
  });

  it("the action doesn't work on base (a page the PR added): inconclusive, not blamed on the PR", async () => {
    const { result } = await run("/new-page", failing, `${baseOrigin}/new-page`);
    assert.equal(result.status, "failed");
    assert.deepEqual(
      [result.baseline?.status, result.baseline?.reason],
      ["inconclusive", "action_failed"],
    );
  });

  it("a problem that didn't reproduce on the preview isn't looked for on base (unconfirmed)", async () => {
    const { result } = await run("/flaky", failing, `${baseOrigin}/flaky`);
    assert.equal(result.reproduction?.status, "not_reproduced");
    assert.deepEqual(
      [result.baseline?.status, result.baseline?.reason],
      ["inconclusive", "unconfirmed"],
    );
    assert.deepEqual(baseHits, []);
  });

  it("without baselineUrl or when off there's no field and base isn't visited", async () => {
    const none = await run("/new-bug", failing, undefined);
    assert.equal(none.result.baseline, undefined);
    assert.equal(none.trace.baseline, undefined);
    const off = await run("/new-bug", failing, `${baseOrigin}/new-bug`, { baselineCompare: false });
    assert.equal(off.result.baseline, undefined);
    assert.deepEqual(baseHits, []);
  });
});

describe("base comparison: address and verdict", () => {
  const call = (url: string) => ({ step: 0, tool: "goto", input: { url }, ok: true });
  const repro = (status: RunReproduction["status"]): RunReproduction => ({
    status,
    checks: [],
    pageProblems: { original: 0, seenAgain: 0 },
    replayedSteps: 1,
    durationMs: 1,
  });

  it("only the preview's own address is moved; relative and external addresses stay the same", () => {
    const out = rebaseCalls(
      [
        call("https://pr-7.shop.app/cart?x=1#top"),
        call("/checkout"),
        call("https://pay.example.com/3ds"),
        { step: 1, tool: "click", input: { role: "button", name: "Pay" }, ok: true },
      ],
      "https://pr-7.shop.app/",
      "https://main.shop.app/",
    );
    assert.deepEqual(
      out.map((c) => c.input.url ?? c.input.name),
      ["https://main.shop.app/cart?x=1#top", "/checkout", "https://pay.example.com/3ds", "Pay"],
    );
  });

  it("the same address and unconfirmed problems aren't compared; a reproduction error fails open", async () => {
    const replay = async () => repro("reproduced");
    const deps = { calls: [], replay, reproduction: repro("reproduced") };
    assert.deepEqual(
      await compareBaseline({
        ...deps,
        runBaseUrl: "https://a.app/x",
        baselineUrl: "https://a.app/y",
      }),
      { status: "inconclusive", reason: "same_origin" },
    );
    assert.deepEqual(
      await compareBaseline({
        ...deps,
        reproduction: undefined,
        runBaseUrl: "https://a.app",
        baselineUrl: "https://b.app",
      }),
      { status: "inconclusive", reason: "unconfirmed" },
    );
    assert.deepEqual(
      await compareBaseline({
        ...deps,
        replay: async () => {
          throw new Error("couldn't open the browser");
        },
        runBaseUrl: "https://a.app",
        baselineUrl: "https://b.app",
      }),
      { status: "inconclusive", reason: "error" },
    );
    // A problem partly reproduced on the PR is compared too
    assert.equal(
      (
        await compareBaseline({
          ...deps,
          reproduction: repro("partial"),
          replay: async () => repro("partial"),
          runBaseUrl: "https://a.app",
          baselineUrl: "https://b.app",
        })
      ).status,
      "partial",
    );
  });
});
