/**
 * CAPTCHA in the loop: real Chromium + a local server + a fake model. When a checkbox is seen a note goes to
 * the model once and switching into its frame is refused; if the model gets stuck and says passed=false
 * without evidence the run ends unfinished (incomplete). If an image puzzle appears the run stops on its own
 * (failed if a problem was found). Invisible reCAPTCHA and a hidden pending puzzle don't count. Frames come
 * from the local server: reCAPTCHA is recognized only by the address path.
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

const PAGES: Record<string, string> = {
  "/": `<!doctype html><title>Sign in</title><h1>Sign in</h1>
    <iframe title="reCAPTCHA" src="/recaptcha/api2/anchor?k=x&size=normal" width="304" height="78"></iframe>
    <button>Sign in</button><a href="/puzzle">Puzzle</a>`,
  "/puzzle": `<!doctype html><title>Sign in</title><h1>Sign in</h1>
    <div><iframe title="recaptcha challenge expires in two minutes" src="/recaptcha/api2/bframe?k=x" width="400" height="580"></iframe></div>`,
  "/quiet": `<!doctype html><title>Shop</title><h1>Shop</h1>
    <iframe title="reCAPTCHA" src="/recaptcha/api2/anchor?k=x&size=invisible" width="256" height="60"></iframe>
    <div style="visibility: hidden; position: absolute; top: -10000px"><iframe title="recaptcha challenge" src="/recaptcha/api2/bframe?k=x" width="400" height="580"></iframe></div>`,
};
const CAPTCHA_FRAME = `<!doctype html><label><input type="checkbox"> I am not a robot</label>`;

before(async () => {
  server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    const body = path.startsWith("/recaptcha/") ? CAPTCHA_FRAME : PAGES[path];
    res.writeHead(body ? 200 : 404, { "content-type": "text/html; charset=utf-8" });
    res.end(body ?? "not found");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => new Promise<void>((r) => server.close(() => r())));

/** A fake model calling tools in order; on each call it stores the last user message sent to the model. */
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

async function run(calls: Call[], path = "/") {
  const seen: string[] = [];
  let trace: RunTrainingTrace | undefined;
  const result = await runFlow(
    {
      runId: crypto.randomUUID(),
      baseUrl: `${base}${path}`,
      flow: { name: "test", instructions: "Sign in and check the account page." },
    },
    undefined,
    undefined,
    {
      decideFn: model(calls, seen),
      onTrainingTrace: (t) => {
        trace = t;
      },
    },
  );
  return { result, seen, trace: trace! };
}

const link = (name: string) => ({ name: "click", input: { role: "link", name } });
const giveUp = {
  name: "finish",
  input: { passed: false, summary: "Could not sign in: the CAPTCHA blocks the form." },
};
const pass = { name: "finish", input: { passed: true, summary: "Works." } };
const NOTE = /This page has a CAPTCHA \(reCAPTCHA\)\. Detectline never solves CAPTCHAs/;

describe("CAPTCHA", { timeout: 120_000 }, () => {
  it("checkbox: the note goes once, the frame isn't entered, a stuck model ends unfinished", async () => {
    const { result, seen, trace } = await run([
      { name: "switch_to_frame", input: { target: "reCAPTCHA" } },
      { name: "press_key", input: { key: "Tab" } },
      giveUp,
    ]);
    assert.match(seen[0]!, NOTE);
    assert.match(seen[1]!, /^Error: Refused: this frame is a CAPTCHA \(reCAPTCHA\)/);
    assert.doesNotMatch(seen[1]!, NOTE);
    assert.doesNotMatch(seen[2]!, NOTE);
    // Unfinished: not failed; the api records `incomplete`
    assert.equal(result.status, "error");
    assert.deepEqual(result.incomplete, { reason: "captcha", path: "/", kind: "recaptcha" });
    assert.match(result.summary, /^The test stopped at a CAPTCHA \(reCAPTCHA\) on \/\./);
    assert.doesNotMatch(result.summary, /charged/);
    assert.match(trace.initialCaptchaNote ?? "", NOTE);
    assert.deepEqual(trace.initialCaptcha, { kind: "recaptcha", blocking: false });
    assert.equal(trace.outcome.status, "error");
    assert.equal(trace.outcome.incomplete?.reason, "captcha");
  });

  it("when an image puzzle appears the run stops unfinished on its own", async () => {
    const { result, seen, trace } = await run([link("Puzzle"), giveUp]);
    assert.equal(seen.length, 1, "the model must not be called after the puzzle");
    assert.equal(result.status, "error");
    assert.deepEqual(result.incomplete, { reason: "captcha", path: "/puzzle", kind: "recaptcha" });
    assert.match(result.summary, /stopped at a CAPTCHA \(reCAPTCHA\) on \/puzzle\./);
    assert.equal(result.steps.at(-1)!.action, "error");
    assert.deepEqual(trace.turns[0]!.captcha, { kind: "recaptcha", blocking: true });
  });

  it("if a problem was found before the puzzle the run stays failed", async () => {
    const { result } = await run([
      { name: "assert_text", input: { text: "Welcome back" } },
      link("Puzzle"),
    ]);
    assert.equal(result.status, "failed");
    assert.match(result.summary, /^Problems found: .*Welcome back.*The test stopped at a CAPTCHA/);
    assert.equal(result.incomplete, undefined);
  });

  it("if the opening page is a puzzle the model is never called", async () => {
    const { result, seen } = await run([giveUp], "/puzzle");
    assert.equal(seen.length, 0);
    assert.equal(result.status, "error");
  });

  it("invisible reCAPTCHA and a hidden pending puzzle don't count", async () => {
    const { result, seen, trace } = await run(
      [{ name: "assert_text", input: { text: "Shop" } }, pass],
      "/quiet",
    );
    assert.equal(result.status, "passed");
    assert.ok(seen.every((s) => !NOTE.test(s)));
    assert.equal(trace.initialCaptcha, undefined);
    assert.ok(trace.turns.every((t) => t.captcha === undefined));
  });

  it("without a CAPTCHA, passed=false without evidence is challenged as before, not unfinished", async () => {
    const { seen } = await run([giveUp, pass], "/quiet");
    assert.equal(seen.length, 2, "the model must be warned once (FinishChallenge)");
  });
});
