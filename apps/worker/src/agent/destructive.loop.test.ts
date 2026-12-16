/**
 * The irreversible action brake in the loop: real Chromium + a local server + a fake model.
 * Unless the instructions ask for it, an account deletion click doesn't work, a dialog confirming the same
 * thing is dismissed and a button pressed with Enter is blocked too; no request reaches the server. The
 * block is marked in the trace; ordinary confirmation dialogs (empty the cart) are still accepted. If the
 * instructions ask, the action works. Mass messages (newsletter, all subscribers) are braked the same way
 * and written to a separate field in the trace.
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

let server: Server;
let base: string;
let deletes = 0;
let sends = 0;

const del = `fetch('/api/delete-account', { method: 'POST' }).then(() => { document.getElementById('status').textContent = 'Account deleted' })`;
const send = `fetch('/api/send-newsletter', { method: 'POST' }).then(() => { document.getElementById('status').textContent = 'Newsletter sent' })`;
const PAGES: Record<string, string> = {
  "/": `<!doctype html><title>Account</title><h1>Your account</h1>
    <p id="status">Ayşe Kaya</p>
    <p id="cart">2 items</p>
    <button onclick="${del}">Delete my account</button>
    <button onclick="if (confirm('Delete your account permanently? This cannot be undone.')) ${del}">Continue</button>
    <button onclick="if (confirm('Remove every item from your cart?')) document.getElementById('cart').textContent = 'Cart is empty'">Empty cart</button>`,
  "/focus": `<!doctype html><title>Danger zone</title><h1>Danger zone</h1>
    <p id="status">Ayşe Kaya</p>
    <button autofocus onclick="${del}">Delete my account</button>`,
  "/newsletter": `<!doctype html><title>Newsletter</title><h1>Newsletter</h1>
    <p id="status">Draft</p>
    <button onclick="${send}">Send newsletter</button>
    <button onclick="if (confirm('Send this email to 12,340 subscribers?')) ${send}">Next</button>`,
};

before(async () => {
  server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    if (path === "/api/send-newsletter") {
      sends += 1;
      res.writeHead(204);
      res.end();
      return;
    }
    if (path === "/api/delete-account") {
      deletes += 1;
      res.writeHead(204);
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

beforeEach(() => {
  deletes = 0;
  sends = 0;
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

const button = (name: string) => ({ name: "click", input: { role: "button", name } });
const assertText = (text: string) => ({ name: "assert_text", input: { text } });
const finish = { name: "finish", input: { passed: true, summary: "Works." } };

async function run(calls: Call[], instructions = "Check the account page.", path = "/") {
  const seen: string[] = [];
  let trace: RunTrainingTrace | undefined;
  const result = await runFlow(
    { runId: crypto.randomUUID(), baseUrl: `${base}${path}`, flow: { name: "test", instructions } },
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

describe("brake on irreversible actions", { timeout: 120_000 }, () => {
  it("an account deletion click doesn't work, isn't counted as a step and is marked in the trace", async () => {
    const { result, seen, trace } = await run([
      button("Delete my account"),
      assertText("Ayşe Kaya"),
      finish,
    ]);
    assert.equal(deletes, 0, "no delete request may reach the server");
    assert.equal(result.status, "passed");
    assert.match(seen[1]!, /^Blocked: "Delete my account" was not run because it would delete/);
    assert.match(seen[1]!, /not a problem in the application/);
    // The blocked decision isn't a step: the first step is assert_text
    assert.deepEqual(
      result.steps.map((s) => s.action),
      ["assert_text", "finish"],
    );
    const blocked = trace.turns[0]!;
    assert.equal(blocked.kind, "model_step");
    assert.equal(blocked.blockedDestructive, "delete_account");
    assert.equal(blocked.decision?.name, "click");
    assert.equal(blocked.toolResult?.isError, true);
    assert.equal(blocked.stepIndex, undefined);
  });

  it("a delete confirmation opened by an innocently named button is dismissed; the cart confirmation is still accepted", async () => {
    const { result, seen, trace } = await run([
      button("Continue"),
      button("Empty cart"),
      assertText("Cart is empty"),
      finish,
    ]);
    assert.equal(deletes, 0);
    assert.equal(result.status, "passed");
    assert.match(
      seen[1]!,
      /A confirm dialog appeared: "Delete your account permanently\? This cannot be undone\."\. Detectline dismissed it because it would delete or close an account/,
    );
    assert.match(seen[2]!, /"Remove every item from your cart\?"\. It was accepted\./);
    assert.deepEqual(trace.turns[0]!.browserEvents, [
      {
        kind: "dialog",
        dialogType: "confirm",
        message: "Delete your account permanently? This cannot be undone.",
        action: "dismissed",
        blockedDestructive: "delete_account",
      },
    ]);
  });

  it("pressing Enter on a focused delete button is blocked too", async () => {
    const { seen, trace } = await run(
      [{ name: "press_key", input: { key: "Enter" } }, assertText("Ayşe Kaya"), finish],
      "Check the danger zone page.",
      "/focus",
    );
    assert.equal(deletes, 0);
    assert.match(seen[1]!, /^Blocked: "Delete my account" was not run/);
    assert.equal(trace.turns[0]!.blockedDestructive, "delete_account");
  });

  it("if the instructions ask, deletion works and the confirmation dialog is accepted", async () => {
    const { result, seen } = await run(
      [button("Continue"), assertText("Account deleted"), finish],
      "Delete the account with the Continue button and check that it is deleted.",
    );
    assert.equal(deletes, 1);
    assert.equal(result.status, "passed");
    assert.match(seen[1]!, /It was accepted\./);
  });

  it("a mass message button and its confirmation dialog are braked, written to a separate field in the trace", async () => {
    const { result, seen, trace } = await run(
      [button("Send newsletter"), button("Next"), assertText("Draft"), finish],
      "Check the newsletter page.",
      "/newsletter",
    );
    assert.equal(sends, 0, "no send request may reach the server");
    assert.equal(result.status, "passed");
    assert.match(
      seen[1]!,
      /^Blocked: "Send newsletter" was not run because it would send a message to many real people/,
    );
    assert.match(
      seen[2]!,
      /"Send this email to 12,340 subscribers\?"\. Detectline dismissed it because it would send a message to many real people/,
    );
    const blocked = trace.turns.find((t) => t.blockedMassMessage);
    assert.equal(blocked?.decision?.name, "click");
    assert.equal(blocked?.blockedDestructive, undefined);
    const dialog = trace.turns
      .flatMap((t) => t.browserEvents ?? [])
      .find((e) => e.kind === "dialog");
    assert.deepEqual(dialog, {
      kind: "dialog",
      dialogType: "confirm",
      message: "Send this email to 12,340 subscribers?",
      action: "dismissed",
      blockedMassMessage: true,
    });
  });

  it("if the instructions ask, the mass send works", async () => {
    const { result } = await run(
      [button("Next"), assertText("Newsletter sent"), finish],
      "Send the newsletter to all subscribers and check that it is sent.",
      "/newsletter",
    );
    assert.equal(sends, 1);
    assert.equal(result.status, "passed");
  });
});
