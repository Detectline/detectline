/**
 * Windows and tabs in the loop: real Chromium + a local server + a fake model.
 * confirm is accepted (or dismissed if asked), the event goes to the model and trace; when the site opens a
 * new tab the agent switches to it and returns when it closes; a 5xx in the new tab counts too.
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
  "/": `<!doctype html><title>Cart</title><h1>Cart</h1>
    <p id="status">2 items</p>
    <button onclick="if (confirm('Empty the cart?')) document.getElementById('status').textContent = 'Cart is empty'">Empty cart</button>
    <button onclick="window.open('/pay', 'pay', 'width=400,height=400')">Pay</button>
    <a href="/help" target="_blank">Help</a>`,
  "/help": `<!doctype html><title>Help</title><h1>Help center</h1>
    <script>fetch('/api/faq')</script>`,
  "/pay": `<!doctype html><title>Bank</title><h1>3D Secure</h1>
    <button onclick="window.opener.document.getElementById('status').textContent = 'Paid'; window.close()">Approve</button>`,
};

before(async () => {
  server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    if (path === "/api/faq") {
      res.writeHead(500);
      res.end();
      return;
    }
    res.writeHead(PAGES[path] ? 200 : 404, { "content-type": "text/html; charset=utf-8" });
    res.end(PAGES[path] ?? "not found");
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

const job = () => ({
  runId: crypto.randomUUID(),
  baseUrl: `${base}/`,
  flow: { name: "test", instructions: "Test the cart." },
});

const button = (name: string, extra: Record<string, unknown> = {}) => ({
  name: "click",
  input: { role: "button", name, ...extra },
});
const assertText = (text: string) => ({ name: "assert_text", input: { text } });
const finish = { name: "finish", input: { passed: true, summary: "Works." } };

async function run(calls: Call[]) {
  const seen: string[] = [];
  let trace: RunTrainingTrace | undefined;
  const result = await runFlow(job(), undefined, undefined, {
    decideFn: model(calls, seen),
    onTrainingTrace: (t) => {
      trace = t;
    },
  });
  return { result, seen, trace: trace! };
}

describe("windows and tabs in the loop", { timeout: 120_000 }, () => {
  it("confirm is accepted: the cart empties, the event goes to the model and trace structured", async () => {
    const { result, seen, trace } = await run([
      button("Empty cart"),
      assertText("Cart is empty"),
      finish,
    ]);
    assert.equal(result.status, "passed");
    assert.equal(result.steps[1]!.ok, true, "confirm must be accepted (it used to be dismissed)");
    assert.match(
      seen[1]!,
      /Browser events since your last action:\n- A confirm dialog appeared: "Empty the cart\?"\. It was accepted\./,
    );
    assert.deepEqual(trace.turns[0]!.browserEvents, [
      { kind: "dialog", dialogType: "confirm", message: "Empty the cart?", action: "accepted" },
    ]);
    assert.equal(trace.turns[1]!.browserEvents, undefined);
  });

  it('the Cancel path is tried with on_dialog="dismiss"; the choice resets on the next tool', async () => {
    const { result, seen } = await run([
      button("Empty cart", { on_dialog: "dismiss" }),
      assertText("2 items"),
      button("Empty cart"),
      assertText("Cart is empty"),
      finish,
    ]);
    assert.equal(result.status, "passed");
    assert.match(seen[1]!, /It was dismissed\./);
    assert.match(seen[3]!, /It was accepted\./);
  });

  it("the payment window becomes the active tab, returns to the opener when it closes", async () => {
    const { result, seen, trace } = await run([
      button("Pay"),
      button("Approve"),
      assertText("Paid"),
      finish,
    ]);
    assert.equal(result.status, "passed");
    // After Pay the model sees the bank's page and the tab line
    assert.match(seen[1]!, /A new tab opened \(tab 1\): http:\/\/127\.0\.0\.1:\d+\/pay/);
    assert.match(seen[1]!, /Tabs: \[0\] .*\[1, current\] .*\/pay/);
    assert.match(seen[1]!, /Title: Bank/);
    // After confirming the window closes, the view is the cart with a single tab again
    assert.match(seen[2]!, /A tab closed: .*\/pay\. You are back on tab 0\./);
    assert.match(seen[2]!, /Title: Cart/);
    assert.doesNotMatch(seen[2]!, /Tabs:/);
    assert.deepEqual(
      trace.turns[1]!.browserEvents?.map((e) => e.kind),
      ["tab_closed"],
    );
  });

  it("a 5xx in a tab opened with target=_blank counts, switch_tab returns", async () => {
    const { result, seen } = await run([
      { name: "click", input: { role: "link", name: "Help" } },
      { name: "switch_tab", input: { tab: 0 } },
      assertText("2 items"),
      { name: "finish", input: { passed: true, summary: "Works." } },
      { name: "finish", input: { passed: true, summary: "Works." } },
    ]);
    assert.equal(result.status, "passed");
    assert.match(seen[1]!, /Title: Help/);
    assert.match(seen[1]!, /Server error: GET \/api\/faq returned 500/);
    assert.match(seen[2]!, /Switched to tab 0/);
    assert.match(seen[2]!, /Tabs: \[0, current\]/);
  });
});
