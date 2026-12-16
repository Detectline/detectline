/** How time waited on the model's rate limit affects the run's time and result (real Chromium). */
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, afterEach, before, describe, it } from "node:test";
import type { RunTrainingTrace } from "@detectline/shared";
import type { WaitBudget } from "./model-gate";

Object.assign(process.env, {
  ALLOW_PRIVATE_TARGETS: "true",
  HEADLESS: "true",
  STEP_CACHE_ENABLED: "false",
  TRAINING_TRACE_ENABLED: "true",
  TRAINING_TRACES_DIR: "",
});
const { runFlow } = await import("./loop");
const { env } = await import("../env");
type DecideFn = NonNullable<NonNullable<Parameters<typeof runFlow>[3]>["decideFn"]>;

const limits = { run: env.runTimeoutMs, wait: env.modelWaitMs };
let server: Server;
let baseUrl = "";

before(async () => {
  server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<!doctype html><title>Shop</title><h1>Cart</h1>");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});
afterEach(() => Object.assign(env, { runTimeoutMs: limits.run, modelWaitMs: limits.wait }));
after(() => new Promise<void>((r) => server.close(() => r())));

/** The first call lasts until it passes the time limit; `waitedMs` of it counts as waited on the rate limit. */
function slowModel(waitedMs: number): DecideFn {
  let n = 0;
  return (async (...[, , , , budget]: [unknown, unknown, unknown, unknown, WaitBudget]) => {
    n += 1;
    if (n === 1) {
      // Until the time limit passes (the browser opening can eat the time on a slow machine)
      while (Date.now() <= budget.deadline) await new Promise((r) => setTimeout(r, 50));
      budget.add(waitedMs);
      // When the extension isn't enough the extended limit passes too
      if (budget.exhausted) {
        while (Date.now() <= budget.deadline) await new Promise((r) => setTimeout(r, 50));
      }
    }
    return {
      id: `m${n}`,
      type: "message",
      role: "assistant",
      model: "fake",
      stop_reason: "tool_use",
      stop_sequence: null,
      content: [
        {
          type: "tool_use",
          id: `t${n}`,
          name: n === 1 ? "assert_text" : "finish",
          input: n === 1 ? { text: "Cart" } : { passed: true, summary: "All good." },
        },
      ],
      usage: { input_tokens: 10, output_tokens: 5 },
    };
  }) as unknown as DecideFn;
}

const run = (decideFn: DecideFn, onTrainingTrace?: (t: RunTrainingTrace) => void) =>
  runFlow(
    { runId: crypto.randomUUID(), baseUrl, flow: { name: "t", instructions: "Check the cart." } },
    undefined,
    undefined,
    { decideFn, ...(onTrainingTrace ? { onTrainingTrace } : {}) },
  );

describe("time waited on the rate limit", { timeout: 120_000 }, () => {
  it("doesn't count toward the test's time", async () => {
    Object.assign(env, { runTimeoutMs: 15_000, modelWaitMs: 60_000 });
    assert.equal((await run(slowModel(30_000))).status, "passed");
  });

  it("without waiting the time limit is the same; error since no problem was seen on the site", async () => {
    Object.assign(env, { runTimeoutMs: 15_000, modelWaitMs: 60_000 });
    const r = await run(slowModel(0));
    // #202: a test running out of time without evidence is error, not failed
    assert.equal(r.status, "error");
    assert.match(r.summary, /time limit/);
  });

  it("if the extension isn't enough either it ends as error, not failed, in the trace too", async () => {
    Object.assign(env, { runTimeoutMs: 15_000, modelWaitMs: 1_000 });
    let trace: RunTrainingTrace | undefined;
    await assert.rejects(
      run(slowModel(1_500), (t) => (trace = t)),
      /run it again in a few minutes/,
    );
    assert.equal(trace?.outcome.status, "error");
  });
});
