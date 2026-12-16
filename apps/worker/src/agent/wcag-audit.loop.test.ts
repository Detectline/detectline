/**
 * The WCAG audit in the loop: real Chromium + a local server + a fake model + real axe-core. Each page is
 * audited once, only serious / critical WCAG A / AA violations are written to the result and trace; nothing
 * goes to the model and the run's result doesn't change.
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
});
const { runFlow } = await import("./loop");
type RunFlowOptions = NonNullable<Parameters<typeof runFlow>[3]>;
type Call = { name: string; input?: Record<string, unknown> };

let server: Server;
let base: string;

// Home page: an image without alt (critical), an unnamed button (critical), low contrast (serious)
const HOME = `<!doctype html><html lang="en"><title>Shop</title><main><h1>Shop</h1>
  <img src="/x.png" width="10" height="10">
  <button><svg width="10" height="10"></svg></button>
  <p style="color:#bbb;background:#fff">Free shipping over $50</p>
  <a href="/about">About</a></main></html>`;
const ABOUT = `<!doctype html><html lang="en"><title>About</title><main><h1>About</h1>
  <p>We sell mugs.</p><a href="/">Home</a></main></html>`;

before(async () => {
  server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    if (path === "/x.png") {
      res.writeHead(404);
      return res.end();
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(path === "/about" ? ABOUT : HOME);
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
      usage: {
        input_tokens: 10,
        output_tokens: 5,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
    };
  }) as unknown as RunFlowOptions["decideFn"];
}

async function run(calls: Call[], extra: Partial<RunFlowOptions> = {}) {
  const seen: string[] = [];
  let trace: RunTrainingTrace | undefined;
  const result = await runFlow(
    {
      runId: crypto.randomUUID(),
      baseUrl: base,
      flow: { name: "about", instructions: "Open About." },
    },
    undefined,
    undefined,
    {
      decideFn: model(calls, seen),
      ...extra,
      onTrainingTrace: (t) => {
        trace = t;
      },
    },
  );
  return { result, seen, trace: trace! };
}

const scenario: Call[] = [
  { name: "click", input: { role: "link", name: "About" } },
  { name: "click", input: { role: "link", name: "Home" } },
  { name: "assert_text", input: { text: "Shop" } },
  { name: "finish", input: { passed: true, summary: "About page opens." } },
  // Repeated for finish warnings (the unnamed button reminder)
  { name: "finish", input: { passed: true, summary: "About page opens." } },
  { name: "finish", input: { passed: true, summary: "About page opens." } },
  { name: "finish", input: { passed: true, summary: "About page opens." } },
];

describe("WCAG audit (axe-core)", { timeout: 120_000 }, () => {
  it("once per page; serious / critical violations in the result and trace, not in the model", async () => {
    const { result, seen, trace } = await run(scenario, { wcagAudit: true });
    assert.equal(result.status, "passed");
    const audit = result.wcagAudit!;
    // / and /about; / isn't audited twice
    assert.equal(audit.pages, 2);
    const rules = audit.findings.map((f) => `${f.path} ${f.rule} ${f.impact}`).sort();
    assert.deepEqual(rules, [
      "/ button-name critical",
      "/ color-contrast serious",
      "/ image-alt critical",
    ]);
    // Critical first
    assert.equal(audit.findings.at(-1)!.impact, "serious");
    const img = audit.findings.find((f) => f.rule === "image-alt")!;
    assert.deepEqual(img.targets, ["img"]);
    assert.ok(img.wcag.includes("wcag2a"));
    assert.match(img.helpUrl ?? "", /^https:\/\/dequeuniversity\.com\//);
    assert.deepEqual(trace.wcagAudit, audit);
    // Report only: not in any text the model saw
    for (const s of seen) assert.doesNotMatch(s, /image-alt|color-contrast|axe|WCAG/i);
  });

  it("no audit when off", async () => {
    const { result, trace } = await run(scenario, { wcagAudit: false });
    assert.equal(result.wcagAudit, undefined);
    assert.equal(trace.wcagAudit, undefined);
  });
});
