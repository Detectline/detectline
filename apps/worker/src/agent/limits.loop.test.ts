/**
 * A run hitting a limit (time, time while replaying the cache, steps, model budget): `failed` if a problem
 * was seen on the site, `error` (free) if there's no evidence. Real Chromium + a fake model.
 */
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { RunTrainingTrace } from "@detectline/shared";

Object.assign(process.env, {
  ALLOW_PRIVATE_TARGETS: "true",
  HEADLESS: "true",
  AGENT_MAX_STEPS: "4",
  RUN_TIMEOUT_MS: "60000",
  STEP_CACHE_ENABLED: "true",
  TRAINING_TRACE_ENABLED: "true",
  TRAINING_TRACES_DIR: "",
});
const { env } = await import("../env");
const { runFlow } = await import("./loop");
const { UsageMeter } = await import("./usage");
type RunFlowOptions = NonNullable<Parameters<typeof runFlow>[3]>;
type StepCache = NonNullable<RunFlowOptions["stepCache"]>;
type CachedSteps = NonNullable<Awaited<ReturnType<StepCache["get"]>>>;
type Call = { name: string; input: Record<string, unknown> };

const SHORT_TIMEOUT_MS = 8_000;

let server: Server;
let base: string;
before(async () => {
  server = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    const body =
      req.url === "/js-error"
        ? `<script>setTimeout(() => { throw new Error("cart broke"); }, 0)</script>`
        : req.url === "/white"
          ? `<p style="color:#fff">Total: $59.90</p>`
          : "";
    res.end(`<!doctype html><title>Shop</title><h1>Shop</h1><p>Ready</p>${body}`);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => new Promise<void>((r) => server.close(() => r())));

const check = (text: string): Call => ({ name: "assert_text", input: { text } });

/** A model making the next call (repeating the last once they run out) and never saying `finish`. */
function model(calls: Call[], delayMs = 0): RunFlowOptions["decideFn"] {
  let n = 0;
  return (async () => {
    if (delayMs) await sleep(delayMs);
    const call = calls[Math.min(n++, calls.length - 1)]!;
    return {
      id: `msg_${n}`,
      type: "message",
      role: "assistant",
      model: "fake",
      stop_reason: "tool_use",
      stop_sequence: null,
      content: [{ type: "tool_use", id: `toolu_${n}`, ...call }],
      usage: { input_tokens: 10, output_tokens: 5 },
    };
  }) as unknown as RunFlowOptions["decideFn"];
}

function cache(steps: CachedSteps, delayMs = 0): StepCache {
  return {
    get: async () => {
      if (delayMs) await sleep(delayMs);
      return steps;
    },
    save: async () => {},
  } as unknown as StepCache;
}

type Limit = "timeout" | "replay-timeout" | "max_steps" | "budget";

async function run(
  limit: Limit,
  path: string,
  calls: Call[],
  extra: { steps?: CachedSteps; falseAlarm?: string } = {},
) {
  let trace: RunTrainingTrace | undefined;
  const { runTimeoutMs } = env;
  const late = SHORT_TIMEOUT_MS + 100;
  if (limit === "timeout" || limit === "replay-timeout") env.runTimeoutMs = SHORT_TIMEOUT_MS;
  try {
    const result = await runFlow(
      {
        runId: crypto.randomUUID(),
        baseUrl: `${base}${path}`,
        flow: { name: "cart", instructions: "Check the shop." },
        ...(limit === "budget" ? { modelBudgetUsd: 0.0001 } : {}),
        ...(extra.falseAlarm
          ? {
              projectContext: {
                falseAlarms: [{ check: "assert_text", target: extra.falseAlarm, page: path }],
              },
            }
          : {}),
      } as unknown as Parameters<typeof runFlow>[0],
      limit === "budget" ? new UsageMeter("claude-opus-5-5") : undefined,
      undefined,
      {
        decideFn: model(calls, limit === "timeout" ? late : 0),
        stepCache:
          limit === "replay-timeout"
            ? cache([{ tool: "assert_text", input: { text: "Ready" } }] as CachedSteps, late)
            : extra.steps
              ? cache(extra.steps)
              : null,
        onTrainingTrace: (t) => {
          trace = t;
        },
      },
    );
    return { result, trace };
  } finally {
    env.runTimeoutMs = runTimeoutMs;
  }
}

const ACTION = {
  timeout: "timeout",
  "replay-timeout": "timeout",
  max_steps: "max_steps",
  budget: "budget",
} as const;
const SUMMARY = {
  timeout: /time limit/,
  "replay-timeout": /time limit/,
  max_steps: /step limit/,
  budget: /spending limit/,
} as const;

describe("a run hitting a limit", { timeout: 240_000 }, () => {
  for (const limit of Object.keys(ACTION) as Limit[]) {
    it(`${limit}: error without evidence`, async () => {
      const { result, trace } = await run(limit, "/", [check("Ready")]);
      assert.equal(result.status, "error");
      assert.equal(result.steps.at(-1)?.action, ACTION[limit]);
      assert.match(result.summary, SUMMARY[limit]);
      assert.equal(result.reproduction, undefined);
      assert.equal(trace?.outcome.status, "error");
      assert.match(trace?.outcome.summary ?? "", SUMMARY[limit]);
    });

    it(`${limit}: failed with a page error`, async () => {
      const { result, trace } = await run(limit, "/js-error", [check("Ready")]);
      assert.equal(result.status, "failed");
      assert.equal(result.steps.at(-1)?.action, ACTION[limit]);
      assert.equal(trace?.outcome.status, "failed");
    });
  }

  it("an open failed check and a visual problem are evidence", async () => {
    const open = await run("max_steps", "/", [check("Missing text"), check("Ready")]);
    assert.equal(open.result.status, "failed");
    const white = await run("max_steps", "/white", [check("Ready")]);
    assert.equal(white.result.status, "failed");
  });

  it("a check the team marked as a false alarm isn't evidence", async () => {
    const { result } = await run("max_steps", "/", [check("Missing text"), check("Ready")], {
      falseAlarm: "missing text",
    });
    assert.equal(result.status, "error");
  });

  it("a failed check replayed from the cache is evidence (unless it's a false alarm)", async () => {
    const steps = [{ tool: "assert_text", input: { text: "Missing text" } }] as CachedSteps;
    const { result } = await run("max_steps", "/", [check("Ready")], { steps });
    assert.equal(result.status, "failed");
    const alarm = await run("max_steps", "/", [check("Ready")], {
      steps,
      falseAlarm: "missing text",
    });
    assert.equal(alarm.result.status, "error");
  });
});
