/**
 * A session dropped mid-run in the loop: real Chromium + a local server + a fake model. If the site signs
 * the agent out and redirects to the sign-in page after it signed in with the test account, the worker
 * signs in again once and leaves a note for the model; the event is written to the summary,
 * `sessionDrops` and the trace. The agent's own sign-out doesn't count. The password appears in no output.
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
});
const { runFlow } = await import("./loop");
type RunFlowOptions = NonNullable<Parameters<typeof runFlow>[3]>;
type Call = { name: string; input?: Record<string, unknown> };

const PASSWORD = "Gizli-Sifre-4821";
const ACCOUNT = { label: "Customer", username: "qa@example.test", password: PASSWORD };

let server: Server;
let base: string;
// The orders page drops the session this many times; sign-ins are rejected after this count
let drops = 0;
let rejectLoginsAfter = Number.POSITIVE_INFINITY;
let logins = 0;

const LOGIN = `<!doctype html><title>Sign in</title><h1>Sign in</h1>
  <form method="post" action="/login">
    <label>Email <input name="email" type="email"></label>
    <label>Password <input name="password" type="password"></label>
    <button>Sign in</button>
  </form>`;

before(async () => {
  server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    const signedIn = /(?:^|;\s*)sid=ok/.test(req.headers.cookie ?? "");
    const html = (body: string, headers: Record<string, string> = {}) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", ...headers });
      res.end(body);
    };
    const redirect = (to: string, headers: Record<string, string> = {}) => {
      res.writeHead(303, { location: to, ...headers });
      res.end();
    };
    if (path === "/login" && req.method === "POST") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const form = new URLSearchParams(body);
        logins++;
        const ok =
          form.get("email") === ACCOUNT.username &&
          form.get("password") === PASSWORD &&
          logins <= rejectLoginsAfter;
        if (!ok)
          return html(LOGIN.replace("<h1>Sign in</h1>", "<h1>Sign in</h1><p>Wrong password</p>"));
        redirect("/account", { "set-cookie": "sid=ok; Path=/" });
      });
      return;
    }
    if (path === "/login") return html(LOGIN);
    if (path === "/logout") return redirect("/login", { "set-cookie": "sid=; Path=/; Max-Age=0" });
    if (!signedIn) return redirect("/login");
    if (path === "/orders") {
      if (drops > 0) {
        drops--;
        return redirect("/login", { "set-cookie": "sid=; Path=/; Max-Age=0" });
      }
      return html(`<!doctype html><title>Orders</title><h1>Orders</h1><p>Order #1</p>`);
    }
    html(`<!doctype html><title>Account</title><h1>Account</h1>
      <a href="/orders">Orders</a> <a href="/logout">Log out</a>`);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => new Promise<void>((r) => server.close(() => r())));

beforeEach(() => {
  drops = 0;
  logins = 0;
  rejectLoginsAfter = Number.POSITIVE_INFINITY;
});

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

async function run(calls: Call[]) {
  const seen: string[] = [];
  let trace: RunTrainingTrace | undefined;
  const result = await runFlow(
    {
      runId: crypto.randomUUID(),
      baseUrl: `${base}/login`,
      flow: { name: "orders", instructions: "Sign in and check the orders page." },
    },
    undefined,
    undefined,
    {
      decideFn: model(calls, seen),
      access: { accounts: [ACCOUNT] },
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
const orders = { name: "click", input: { role: "link", name: "Orders" } };
const seeOrder = { name: "assert_text", input: { text: "Order #1" } };
const pass = { name: "finish", input: { passed: true, summary: "Orders page works." } };
const NOTE =
  /the site signed the test account out during the test and showed its sign-in page \(\/login\)/;

describe("a session dropped mid-run", { timeout: 120_000 }, () => {
  it("dropped session: the worker signs in again once, a note goes to the model, written to the report and trace", async () => {
    drops = 1;
    const { result, seen, trace } = await run([...signIn, orders, orders, seeOrder, pass]);
    assert.equal(result.status, "passed");
    // The note is in the observation where the drop was seen (after step 4) and only there
    assert.match(seen[4]!, NOTE);
    assert.match(seen[4]!, /Detectline signed back in as "Customer" automatically/);
    assert.match(seen[4]!, /URL: http:\/\/127\.0\.0\.1:\d+\/account/);
    assert.equal(seen.filter((s) => NOTE.test(s)).length, 1);
    assert.deepEqual(result.sessionDrops, [
      { step: 4, path: "/login", account: "Customer", relogin: "succeeded" },
    ]);
    assert.match(
      result.summary,
      /^Orders page works\. Note: the site signed the test account out during the test \(on \/login after step 4\); Detectline signed back in automatically\.$/,
    );
    const turn = trace.turns.find((t) => t.sessionDrop);
    assert.equal(turn?.sessionDrop?.relogin, "succeeded");
    assert.match(turn!.sessionNote!, NOTE);
    assert.deepEqual(trace.outcome.sessionDrops, result.sessionDrops);
    // The password is in no output
    assert.ok(!JSON.stringify(result).includes(PASSWORD));
    assert.ok(!JSON.stringify(trace).includes(PASSWORD));
    assert.ok(!seen.join("\n").includes(PASSWORD));
  });

  it("no re-sign-in on the second drop; the model signs in itself, the report states both drops", async () => {
    drops = 2;
    const { result, seen } = await run([
      ...signIn,
      orders,
      orders,
      ...signIn,
      orders,
      seeOrder,
      pass,
    ]);
    assert.equal(result.status, "passed");
    assert.match(seen[5]!, /Detectline already signed back in once in this test/);
    assert.deepEqual(
      result.sessionDrops?.map((d) => d.relogin),
      ["succeeded", "skipped"],
    );
    assert.match(
      result.summary,
      /signed the test account out during the test 2 times \(first on \/login after step 4\)/,
    );
  });

  it("the model is told if the re-sign-in doesn't work", async () => {
    drops = 1;
    rejectLoginsAfter = 1;
    const { result, seen } = await run([
      ...signIn,
      orders,
      { name: "finish", input: { passed: true, summary: "Could not reach the orders." } },
    ]);
    assert.match(seen[4]!, /tried to sign back in as "Customer" but it didn't work/);
    assert.deepEqual(result.sessionDrops?.[0]?.relogin, "failed");
    assert.match(result.summary, /signing back in automatically didn't work\.$/);
  });

  it("the agent's own sign-out isn't a drop", async () => {
    const { result, seen } = await run([
      ...signIn,
      { name: "click", input: { role: "link", name: "Log out" } },
      { name: "finish", input: { passed: true, summary: "Sign out works." } },
    ]);
    assert.equal(result.status, "passed");
    assert.equal(result.sessionDrops, undefined);
    assert.ok(seen.every((s) => !NOTE.test(s)));
    assert.equal(result.summary, "Sign out works.");
  });

  it("no drop if there was never a sign-in (wrong password screen)", async () => {
    rejectLoginsAfter = 0;
    const { result, seen } = await run([
      ...signIn,
      { name: "finish", input: { passed: true, summary: "The sign-in page shows an error." } },
    ]);
    assert.equal(result.sessionDrops, undefined);
    assert.ok(seen.every((s) => !NOTE.test(s)));
  });
});
