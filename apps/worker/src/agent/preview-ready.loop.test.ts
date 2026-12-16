/**
 * Waiting for the preview in the loop: real Chromium + a local server + a fake model (with real waits).
 * - If the first opens return 503 and it opens later, the agent sees neither the error page nor the 503;
 *   page measurement is taken from the opened page.
 * - If it never opens the run ends with a clear message and the model is never called (no tokens spent).
 */
import assert from "node:assert/strict";
import type Anthropic from "@anthropic-ai/sdk";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import type { StepResult } from "@detectline/shared";

Object.assign(process.env, {
  ALLOW_PRIVATE_TARGETS: "true",
  HEADLESS: "true",
  AGENT_MAX_STEPS: "40",
  RUN_TIMEOUT_MS: "60000",
  STEP_CACHE_ENABLED: "false",
  TRAINING_TRACE_ENABLED: "false",
  TRAINING_TRACES_DIR: "",
});
const { runFlow } = await import("./loop");
type RunFlowOptions = NonNullable<Parameters<typeof runFlow>[3]>;

let server: Server;
let base: string;
/** Status codes to return for "/" in order (200 once they run out). */
let statuses: number[] = [];

before(async () => {
  server = createServer((_req, res) => {
    const status = statuses.shift() ?? 200;
    res.writeHead(status, { "content-type": "text/html; charset=utf-8" });
    res.end(
      status === 200
        ? "<!doctype html><title>Shop</title><h1>Shop</h1><p>Toplam 1.080,00 TL</p>"
        : `<!doctype html><title>Error</title><h1>${status} Service Unavailable</h1>`,
    );
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});

after(() => new Promise<void>((r) => server.close(() => r())));

function model(seen: string[]): RunFlowOptions["decideFn"] {
  const calls = [
    { name: "assert_text", input: { text: "Toplam" } },
    { name: "finish", input: { passed: true, summary: "ok" } },
  ];
  let n = 0;
  return (async (_s: string, messages: Anthropic.Messages.MessageParam[]) => {
    seen.push(JSON.stringify(messages));
    const call = calls[n++];
    if (!call) throw new Error("Fake model: the scenario ran out");
    return {
      id: `m${n}`,
      type: "message",
      role: "assistant",
      model: "fake",
      stop_reason: "tool_use",
      stop_sequence: null,
      content: [{ type: "tool_use", id: `t${n}`, name: call.name, input: call.input }],
      usage: {
        input_tokens: 1,
        output_tokens: 1,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
    };
  }) as unknown as RunFlowOptions["decideFn"];
}

const job = () => ({
  runId: crypto.randomUUID(),
  baseUrl: base,
  flow: { name: "ready", instructions: "Check the shop." },
});

describe("opening while the preview isn't ready", { timeout: 120_000 }, () => {
  it("503 first, then the preview opens: the agent sees neither the error page nor the 503", async () => {
    statuses = [503, 503];
    const seen: string[] = [];
    const result = await runFlow(job(), undefined, undefined, {
      decideFn: model(seen),
      perfMetrics: true,
    });
    assert.equal(result.status, "passed");
    assert.doesNotMatch(seen[0]!, /Page problems|returned 503|Service Unavailable/);
    assert.match(seen[0]!, /Toplam 1\.080,00 TL/);
    // Page measurement from the opened page, not the 503 attempt
    assert.deepEqual(
      result.performance?.map((p) => [p.path, p.status]),
      [["/", 200]],
    );
  });

  it("if it never opens: a clear message, error, the model is never called", async () => {
    statuses = Array(20).fill(503);
    process.env.PREVIEW_READY_TIMEOUT_MS = "2500";
    const seen: string[] = [];
    const steps: StepResult[] = [];
    try {
      await assert.rejects(
        runFlow(job(), undefined, undefined, { decideFn: model(seen), steps }),
        // The error's message going to the api and the PR (index.ts sends err.message)
        (err: unknown) =>
          err instanceof Error &&
          /^The preview did not respond within \d+ s \(last answer: HTTP 503\)/.test(err.message),
      );
    } finally {
      delete process.env.PREVIEW_READY_TIMEOUT_MS;
      statuses = [];
    }
    assert.equal(seen.length, 0, "the model must not be called");
    assert.equal(steps.at(-1)?.action, "error");
    assert.match(steps.at(-1)!.detail, /The preview did not respond/);
  });
});
