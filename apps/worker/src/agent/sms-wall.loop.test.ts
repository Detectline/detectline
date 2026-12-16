/**
 * The SMS / 2FA code wall in the loop: real Chromium + a local server + a fake model. When the "enter the
 * code we sent to your phone" screen appears after sign-in, a note goes to the model once; if the model
 * says passed=false there without evidence, the run ends unfinished (incomplete, reason "sms_code") as
 * "no problems up to here". If a problem was found, the model left the wall or says passed=true, the old
 * behavior holds. A screen that also looks like an email wall counts as an email wall.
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
    <form action="/verify-phone"><label>Email <input name="email"></label>
    <label>Password <input type="password" name="password"></label>
    <button>Sign in</button></form>`,
  "/verify-phone": `<!doctype html><title>Two-step verification</title><h1>Two-step verification</h1>
    <p>Enter the 6-digit code we sent to +1 *** *** 1234.</p>
    <label>Code <input name="code" inputmode="numeric"></label>
    <button>Verify</button><a href="/">Back</a>`,
  "/both": `<!doctype html><title>Verify</title><h1>Verify your account</h1>
    <p>We sent a verification code to your email and by SMS to your phone. Check your inbox.</p>
    <label>Code <input name="code"></label>`,
};

before(async () => {
  server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    const body = PAGES[path];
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
      flow: { name: "test", instructions: "Sign up and check the dashboard." },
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

const signUp: Call[] = [
  { name: "fill", input: { role: "textbox", name: "Email", value: "user@example.com" } },
  { name: "click", input: { role: "button", name: "Sign in" } },
];
const giveUp = {
  name: "finish",
  input: { passed: false, summary: "Could not reach the dashboard: the SMS code is needed." },
};
const pass = { name: "finish", input: { passed: true, summary: "Sign-in works." } };
const NOTE = /This page waits for a code sent to a phone \(SMS\) or shown in an authenticator app/;
const EMAIL_NOTE = /This page waits for something in an email inbox/;

describe("SMS / 2FA code wall", { timeout: 120_000 }, () => {
  it("code screen after sign-in: the note goes once, a stuck model ends unfinished", async () => {
    const { result, seen, trace } = await run([
      ...signUp,
      { name: "press_key", input: { key: "Tab" } },
      giveUp,
    ]);
    assert.doesNotMatch(seen[0]!, NOTE, "the sign-in page isn't a wall");
    assert.match(seen[2]!, NOTE);
    assert.doesNotMatch(seen[3]!, NOTE, "the note isn't sent again on the same page");
    // Unfinished: not failed; the api records `incomplete`
    assert.equal(result.status, "error");
    assert.deepEqual(result.incomplete, { reason: "sms_code", path: "/verify-phone" });
    assert.match(
      result.summary,
      /^No problems were found up to the phone verification screen on \/verify-phone\./,
    );
    assert.doesNotMatch(result.summary, /charged/);
    assert.equal(trace.outcome.status, "error");
    assert.deepEqual(trace.outcome.incomplete, result.incomplete);
    assert.ok(trace.turns.some((t) => t.smsWall && NOTE.test(t.smsWallNote ?? "")));
  });

  it("if a problem was found before the wall the run stays failed", async () => {
    const { result } = await run([
      { name: "assert_text", input: { text: "Welcome back" } },
      ...signUp,
      // A failed check is evidence: it doesn't count as unfinished because of the wall (ends even if a finish warning comes)
      giveUp,
      giveUp,
    ]);
    assert.equal(result.status, "failed");
    assert.equal(result.incomplete, undefined);
  });

  it("passed=true at the wall passes as before", async () => {
    const { result } = await run([...signUp, pass]);
    assert.equal(result.status, "passed");
    assert.equal(result.summary, "Sign-in works.");
  });

  it("if the opening page is the wall the note goes in the first message", async () => {
    const { seen, trace } = await run([pass], "/verify-phone");
    assert.match(seen[0]!, NOTE);
    assert.equal(trace.initialSmsWall, true);
    assert.match(trace.initialSmsWallNote ?? "", NOTE);
  });

  it("email and SMS together count as an email wall, both notes don't go at once", async () => {
    const { seen, trace } = await run([pass], "/both");
    assert.match(seen[0]!, EMAIL_NOTE);
    assert.doesNotMatch(seen[0]!, NOTE);
    assert.equal(trace.initialEmailWall, true);
    assert.equal(trace.initialSmsWall, undefined);
  });

  it("if the model left the wall, passed=false without evidence is challenged as before", async () => {
    const { seen } = await run([
      ...signUp,
      { name: "click", input: { role: "link", name: "Back" } },
      giveUp,
      pass,
    ]);
    assert.equal(seen.length, 5, "the model must be warned once (FinishChallenge)");
  });
});
