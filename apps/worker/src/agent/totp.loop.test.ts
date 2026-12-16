/**
 * Authenticator codes in the loop: real Chromium + a local server + a fake model. If the test account has a
 * key, the worker generates and types the code on the code screen after sign-in and leaves a note for the
 * model; the key and code aren't in the trace, the report or the text the model sees. Without a key the
 * usual SMS wall note goes; with a wrong key a "couldn't sign in" note goes.
 */
import assert from "node:assert/strict";
import type Anthropic from "@anthropic-ai/sdk";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, it } from "node:test";
import type { RunTrainingTrace } from "@detectline/shared";
import { parseTotpSecret, totpCode } from "../browser/totp";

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

const PASSWORD = "Gizli-Sifre-4821";
const SECRET = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";
const ACCOUNT = { label: "Customer", username: "qa@example.test", password: PASSWORD };

let server: Server;
let base: string;
/** Codes sent to the server (must not appear in the trace). */
let codes: string[] = [];

const LOGIN = `<!doctype html><title>Sign in</title><h1>Sign in</h1>
  <form method="post" action="/login">
    <label>Email <input name="email" type="email"></label>
    <label>Password <input name="password" type="password"></label>
    <button>Sign in</button>
  </form>`;
const TWO_FA = (error = "") => `<!doctype html><title>Two-step verification</title>
  <h1>Two-step verification</h1>${error}
  <p>Enter the 6-digit code from your authenticator app.</p>
  <form method="post" action="/2fa">
    <label>Code <input name="code" autocomplete="one-time-code" inputmode="numeric"></label>
    <button>Verify</button>
  </form>`;

const valid = (code: string) => {
  const p = parseTotpSecret(SECRET)!;
  const now = Date.now();
  return [now - 30_000, now, now + 30_000].some((t) => totpCode(p, t) === code);
};

before(async () => {
  server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    const cookie = req.headers.cookie ?? "";
    const html = (body: string, headers: Record<string, string> = {}) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", ...headers });
      res.end(body);
    };
    const redirect = (to: string, headers: Record<string, string> = {}) => {
      res.writeHead(303, { location: to, ...headers });
      res.end();
    };
    const form = (cb: (f: URLSearchParams) => void) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => cb(new URLSearchParams(body)));
    };
    if (path === "/login" && req.method === "POST") {
      return form((f) => {
        if (f.get("email") !== ACCOUNT.username || f.get("password") !== PASSWORD)
          return html(LOGIN);
        redirect("/2fa", { "set-cookie": "stage=pw; Path=/" });
      });
    }
    if (path === "/login") return html(LOGIN);
    if (path === "/2fa" && req.method === "POST") {
      return form((f) => {
        const code = f.get("code") ?? "";
        codes.push(code);
        if (!/stage=pw/.test(cookie) || !valid(code))
          return html(TWO_FA("<p>That code did not work.</p>"));
        redirect("/account", { "set-cookie": "sid=ok; Path=/" });
      });
    }
    if (path === "/2fa") return html(TWO_FA());
    if (!/sid=ok/.test(cookie)) return redirect("/login");
    html(`<!doctype html><title>Account</title><h1>Account</h1><p>Welcome back</p>`);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => new Promise<void>((r) => server.close(() => r())));

beforeEach(() => {
  codes = [];
});

/** A fake model calling tools in order; on each call it stores the whole conversation sent to the model. */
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

async function run(calls: Call[], totpSecret?: string) {
  const seen: string[] = [];
  let trace: RunTrainingTrace | undefined;
  const result = await runFlow(
    {
      runId: crypto.randomUUID(),
      baseUrl: `${base}/login`,
      flow: { name: "account", instructions: "Sign in and check the account page." },
    },
    undefined,
    undefined,
    {
      decideFn: model(calls, seen),
      access: { accounts: [{ ...ACCOUNT, ...(totpSecret ? { totpSecret } : {}) }] },
      onTrainingTrace: (t) => {
        trace = t;
      },
    },
  );
  return { result, seen, trace: trace! };
}

const signIn: Call[] = [
  { name: "fill_credential", input: { account: "Customer", field: "username", name: "Email" } },
  { name: "fill_credential", input: { account: "Customer", field: "password", name: "Password" } },
  { name: "click", input: { role: "button", name: "Sign in" } },
];
const welcome = { name: "assert_text", input: { text: "Welcome back" } };
const pass = { name: "finish", input: { passed: true, summary: "Account page works." } };
const lastMessage = (s: string) => {
  const messages = JSON.parse(s) as Anthropic.Messages.MessageParam[];
  return JSON.stringify(messages[messages.length - 1]);
};

describe("authenticator codes", { timeout: 120_000 }, () => {
  it("with a key the worker types the code; the key and code appear nowhere", async () => {
    const { result, seen, trace } = await run([...signIn, welcome, pass], SECRET);
    assert.equal(result.status, "passed");
    assert.equal(codes.length, 1);
    // The first message says the worker types the account's codes
    assert.match(seen[0]!, /two-step codes from an authenticator app are entered by Detectline/);
    // The note is in the observation after sign-in; the model sees the page after the code screen
    const afterSignIn = lastMessage(seen[3]!);
    assert.match(afterSignIn, /Detectline generated the one-time code for \\"Customer\\"/);
    assert.match(afterSignIn, /URL: http:\/\/127\.0\.0\.1:\d+\/account/);
    assert.doesNotMatch(afterSignIn, /This page waits for a code sent to a phone/);
    const turn = trace.turns.find((t) => t.totp)!;
    assert.deepEqual(turn.totp, {
      step: 3,
      path: "/2fa",
      account: "Customer",
      result: "succeeded",
    });
    assert.match(turn.totpNote!, /Detectline generated the one-time code/);
    const everything = JSON.stringify({ seen, trace, result });
    assert.ok(!everything.includes(SECRET), "the key must not leak");
    assert.ok(!everything.includes(codes[0]!), "the code must not leak");
  });

  it("without a key the usual SMS wall note goes, no code is typed", async () => {
    const { seen, trace } = await run([...signIn, pass]);
    assert.equal(codes.length, 0);
    assert.match(lastMessage(seen[3]!), /This page waits for a code sent to a phone/);
    assert.ok(!trace.turns.some((t) => t.totp));
  });

  it("with a wrong key a code-failed note goes, tried once", async () => {
    const { seen, trace } = await run([...signIn, pass], "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
    assert.equal(codes.length, 1);
    assert.match(lastMessage(seen[3]!), /but the page still asks for a code/);
    assert.equal(trace.turns.find((t) => t.totp)!.totp!.result, "failed");
  });
});
