/**
 * Briefly shown messages in the loop: real Chromium + a local server + a fake model. A notification that
 * appears and disappears during an action goes to the model with a "Messages shown briefly" note and is
 * written to the trace; a message still in the view isn't repeated; the conversation rebuilt from the trace
 * is the same as what the model saw.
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
  BRIEF_MESSAGES_ENABLED: "true",
});
const { runFlow } = await import("./loop");
const { rebuildConversation, normalizeAssistantBlock } = await import("../training/rebuild");
type RunFlowOptions = NonNullable<Parameters<typeof runFlow>[3]>;
type MessageParam = Anthropic.Messages.MessageParam;
type Call = { name: string; input?: Record<string, unknown> };

let server: Server;
let base: string;

// "Save" shows a short notification and removes it; "Delete" leaves a lasting warning
const PAGE = `<!doctype html><title>Profile</title><h1>Profile</h1>
  <button onclick="toast()">Save</button>
  <button onclick="document.getElementById('err').textContent = 'Could not delete profile'">Delete</button>
  <button onclick="copied()">Copy link</button>
  <div id="toasts"></div>
  <p role="alert" id="err"></p>
  <p role="status" id="live"></p>
  <script>
    // The same text is written into the same region and removed (a persistent live region)
    function copied() {
      const live = document.getElementById("live");
      live.textContent = "Link copied";
      setTimeout(() => { live.textContent = ""; }, 50);
    }
    function toast() {
      const t = document.createElement("div");
      t.setAttribute("role", "status");
      t.textContent = "Profile saved";
      document.getElementById("toasts").appendChild(t);
      setTimeout(() => t.remove(), 50);
    }
  </script>`;

before(async () => {
  server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(PAGE);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => new Promise<void>((r) => server.close(() => r())));

function model(calls: Call[], seen: MessageParam[][]): RunFlowOptions["decideFn"] {
  let n = 0;
  return (async (_system: string, messages: MessageParam[]) => {
    seen.push(structuredClone(messages));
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

function textOf(messages: MessageParam[]): string {
  const last = messages[messages.length - 1]!.content;
  if (!Array.isArray(last)) return String(last);
  return last
    .map((b) => (b.type === "text" ? b.text : b.type === "tool_result" ? String(b.content) : ""))
    .join("\n");
}

function comparable(messages: MessageParam[]): unknown {
  return messages.map((m) => ({
    role: m.role,
    content: (Array.isArray(m.content) ? m.content : [{ type: "text", text: m.content }]).map(
      (block) => {
        const b = { ...(block as unknown as Record<string, unknown>) };
        delete b.cache_control;
        return m.role === "assistant" ? normalizeAssistantBlock(b) : b;
      },
    ),
  }));
}

async function run(calls?: Call[]) {
  const seen: MessageParam[][] = [];
  let trace: RunTrainingTrace | undefined;
  const result = await runFlow(
    {
      runId: crypto.randomUUID(),
      baseUrl: base,
      flow: { name: "profile", instructions: "Save the profile." },
    },
    undefined,
    undefined,
    {
      decideFn: model(
        calls ?? [
          { name: "click", input: { role: "button", name: "Save" } },
          { name: "click", input: { role: "button", name: "Delete" } },
          { name: "finish", input: { passed: true, summary: "Profile saved." } },
        ],
        seen,
      ),
      onTrainingTrace: (t) => {
        trace = t;
      },
    },
  );
  return { result, seen, trace: trace! };
}

function assertRebuilt(seen: MessageParam[][], trace: RunTrainingTrace) {
  const rebuilt = rebuildConversation(trace);
  assert.equal(rebuilt.length, seen.length);
  for (let i = 0; i < seen.length; i++) {
    assert.deepEqual(comparable(rebuilt[i]!.messages), comparable(seen[i]!), `turn ${i}`);
  }
}

describe("briefly shown messages", { timeout: 120_000 }, () => {
  it("a disappearing notification goes to the model and trace; a lasting warning isn't repeated", async () => {
    const { result, seen, trace } = await run();
    assert.equal(result.status, "passed");
    assert.doesNotMatch(textOf(seen[0]!), /Messages shown briefly/);
    assert.match(textOf(seen[1]!), /Messages shown briefly[^\n]*\n- "Profile saved"$/m);
    // The warning stays in the view: not repeated as a note
    assert.doesNotMatch(textOf(seen[2]!), /Messages shown briefly/);
    assert.match(textOf(seen[2]!), /Could not delete profile/);

    const save = trace.turns.find((t) => t.decision?.name === "click")!;
    assert.deepEqual(save.briefMessages, ["Profile saved"]);
    assert.match(save.briefMessagesNote!, /^Messages shown briefly/);
    assertRebuilt(seen, trace);
  });

  it("when off it doesn't go to the model, only to the trace", async () => {
    process.env.BRIEF_MESSAGES_ENABLED = "false";
    try {
      const { seen, trace } = await run();
      assert.ok(seen.every((m) => !/Messages shown briefly/.test(textOf(m))));
      const save = trace.turns.find((t) => t.decision?.name === "click")!;
      assert.deepEqual(save.briefMessages, ["Profile saved"]);
      assert.equal(save.briefMessagesNote, undefined);
      assertRebuilt(seen, trace);
    } finally {
      process.env.BRIEF_MESSAGES_ENABLED = "true";
    }
  });

  it("the same message reappearing in the same region is reported again", async () => {
    const { seen, trace } = await run([
      { name: "click", input: { role: "button", name: "Copy link" } },
      { name: "click", input: { role: "button", name: "Copy link" } },
      { name: "finish", input: { passed: true, summary: "Copied." } },
    ]);
    const copies = trace.turns.filter((t) => t.decision?.name === "click");
    assert.equal(copies.length, 2);
    assert.deepEqual(copies[0]!.briefMessages, ["Link copied"]);
    assert.deepEqual(copies[1]!.briefMessages, ["Link copied"]);
    assert.match(textOf(seen[2]!), /Messages shown briefly[^\n]*\n- "Link copied"$/m);
    assertRebuilt(seen, trace);
  });
});
