/**
 * The browser's language and time zone in the loop: real Chromium + a local server + a fake model. It
 * opens with the site user's settings (navigator.language, Accept-Language, Intl date format); a note goes
 * to the model and a field to the trace. Without them the worker default behaves exactly as before.
 */
import assert from "node:assert/strict";
import type Anthropic from "@anthropic-ai/sdk";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import type { RunJob, RunTrainingTrace } from "@detectline/shared";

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
// Each request's language (the reproduction's clean session must open with the same language too)
const languages: string[] = [];

before(async () => {
  server = createServer((req, res) => {
    languages.push(String(req.headers["accept-language"] ?? "").split(",")[0]!);
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    // The server writes Accept-Language, the page navigator.language and the local time of a fixed moment
    res.end(`<!doctype html><html lang="en_us"><title>Shop</title><h1>Shop</h1>
      <p>Header: ${String(req.headers["accept-language"] ?? "").split(",")[0]}</p>
      <p id="lang"></p><p id="time"></p><p>Total: $59.90</p>
      <script>
        document.getElementById('lang').textContent = 'Language: ' + navigator.language;
        document.getElementById('time').textContent = 'Hour: ' +
          new Date(Date.UTC(2026, 0, 15, 12, 0)).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
      </script>`);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => new Promise<void>((r) => server.close(() => r())));

/** A fake model that calls tools in order; keeps the text of the last user message on each call. */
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

// As if the total were computed wrong: the "expected" amount sent to the model is formatted in the browser's language
const wrongTotal = { name: "check_amount", input: { label: "Total", formula: "1234.5" } };
const pass = { name: "finish", input: { passed: true, summary: "Fine." } };

async function run(extra: Partial<RunJob>, calls: Call[]) {
  const seen: string[] = [];
  let trace: RunTrainingTrace | undefined;
  const result = await runFlow(
    {
      runId: crypto.randomUUID(),
      baseUrl: `${base}/`,
      flow: { name: "shop", instructions: "Open the shop." },
      ...extra,
    },
    undefined,
    undefined,
    {
      decideFn: model(calls, seen),
      reproCheck: false,
      onTrainingTrace: (t) => {
        trace = t;
      },
    },
  );
  return { seen, trace: trace!, result };
}

describe("browser language and time zone in the loop", { timeout: 120_000 }, () => {
  it("opens with the job's language and time zone; a note to the model, a field in the trace", async () => {
    const { seen, trace, result } = await run({ locale: "en-US", timezoneId: "America/New_York" }, [
      wrongTotal,
      pass,
      pass,
    ]);
    assert.match(
      seen[0]!,
      /Browser: language en-US, time zone America\/New_York\. Dates, amounts and texts appear/,
    );
    assert.match(seen[0]!, /Header: en-US/);
    assert.match(seen[0]!, /Language: en-US/);
    // 12:00 UTC = 07:00 New York (January)
    assert.match(seen[0]!, /Hour: 07:00/);
    assert.match(seen[1]!, /does not match the expected 1,234\.50/);
    assert.equal(trace.locale, "en-US");
    assert.equal(trace.timezoneId, "America/New_York");
    assert.equal(result.status, "failed");
  });

  it("the reproduction's clean session opens with the same language too", async () => {
    languages.length = 0;
    const seen: string[] = [];
    const result = await runFlow(
      {
        runId: crypto.randomUUID(),
        baseUrl: `${base}/`,
        flow: { name: "shop", instructions: "Open the shop." },
        locale: "de-DE",
      },
      undefined,
      undefined,
      {
        decideFn: model(
          [
            wrongTotal,
            { name: "finish", input: { passed: false, summary: "Wrong total." } },
            { name: "finish", input: { passed: false, summary: "Wrong total." } },
          ],
          seen,
        ),
        reproCheck: true,
        collectTrainingTrace: false,
      },
    );
    assert.equal(result.reproduction?.status, "reproduced");
    // Opening requests of the run and the reproduction
    assert.ok(languages.length >= 2);
    assert.deepEqual([...new Set(languages)], ["de-DE"]);
  });

  it("without them, the worker default: no note to the model, no field in the trace", async () => {
    const { seen, trace, result } = await run({}, [wrongTotal, pass, pass]);
    assert.ok(!seen[0]!.includes("Browser: language"));
    // The site's own language goes to the api with the result (for later tests)
    assert.equal(result.siteLanguage, "en-US");
    assert.match(seen[0]!, /Header: en-US/);
    assert.match(seen[0]!, /Language: en-US/);
    assert.match(seen[1]!, /does not match the expected 1,234\.50/);
    assert.equal(trace.locale, undefined);
    assert.equal(trace.timezoneId, undefined);
  });
});
