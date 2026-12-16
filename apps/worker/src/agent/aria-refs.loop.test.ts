/**
 * Targeting by ref in the loop (ARIA_REFS_ENABLED): real Chromium + a local server + a fake model. The second
 * of two same-named buttons and an unnamed icon button are reached by ref; the unnamed button hits the
 * delete brake via its hint; a stale ref gives a descriptive error. The trace keeps the model's decision (ref).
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
  ARIA_REFS_ENABLED: "true",
});
const { runFlow } = await import("./loop");
const { toolDefinitions } = await import("./tools");
type RunFlowOptions = NonNullable<Parameters<typeof runFlow>[3]>;
type Call = { name: string; input?: Record<string, unknown> };
/** A step of the fake model: a fixed call or a call built from the last view. */
type Step = Call | ((view: string) => Call);

let server: Server;
let base: string;

const SHOP = `<!doctype html><title>Shop</title><h1>Shop</h1>
  <div><h2>Blue mug</h2><button onclick="add('blue')">Add to cart</button></div>
  <div><h2>Red mug</h2><button onclick="add('red')">Add to cart</button></div>
  <p id="cart">Cart: empty</p>
  <section><h2>Delete account</h2>
    <button onclick="document.getElementById('cart').textContent = 'Account deleted'">
      <svg class="lucide-trash" width="10" height="10"></svg></button>
  </section>
  <script>function add(x) { document.getElementById('cart').textContent = 'Cart: ' + x; }</script>`;

before(async () => {
  server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(SHOP);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => new Promise<void>((r) => server.close(() => r())));

/** A fake model calling tools in order; on each call it stores the last user message sent to the model. */
function model(steps: Step[], seen: string[]): RunFlowOptions["decideFn"] {
  let n = 0;
  return (async (_system: string, messages: Anthropic.Messages.MessageParam[]) => {
    const last = messages[messages.length - 1]!.content;
    const view = Array.isArray(last)
      ? last
          .map((b) =>
            b.type === "text" ? b.text : b.type === "tool_result" ? String(b.content) : "",
          )
          .join("\n")
      : String(last);
    seen.push(view);
    const step = steps[n++];
    if (!step) throw new Error("Fake model: the scenario ran out");
    const call = typeof step === "function" ? step(view) : step;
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

async function run(steps: Step[]) {
  const seen: string[] = [];
  let trace: RunTrainingTrace | undefined;
  const result = await runFlow(
    {
      runId: crypto.randomUUID(),
      baseUrl: base,
      flow: { name: "cart", instructions: "Add the red mug to the cart." },
    },
    undefined,
    undefined,
    {
      decideFn: model(steps, seen),
      onTrainingTrace: (t) => {
        trace = t;
      },
    },
  );
  return { result, seen, trace: trace! };
}

/** The ref of the control hinted in the view. */
function refOf(view: string, hint: RegExp): string {
  const line = view.split("\n").find((l) => /\[ref=/.test(l) && hint.test(l));
  const ref = line && /\[ref=([a-z0-9]+)\]/.exec(line)?.[1];
  if (!ref) throw new Error(`No ref in the view: ${hint}\n${view}`);
  return ref;
}

const pass = { name: "finish", input: { passed: true, summary: "Red mug added." } };

describe("targeting by ref", { timeout: 120_000 }, () => {
  it("tool definitions take a ref, role and name aren't required", () => {
    const click = toolDefinitions.find((t) => t.name === "click")!;
    const schema = click.input_schema as unknown as { properties: object; required: string[] };
    assert.ok("ref" in schema.properties);
    assert.deepEqual(schema.required, []);
  });

  it("refs and hints in the view only on same-named and unnamed controls", async () => {
    const { seen } = await run([pass]);
    const view = seen[0]!;
    assert.match(view, /- button "Add to cart" \[ref=e\d+\] hint="in:Blue mug"/);
    assert.match(view, /- button "Add to cart" \[ref=e\d+\] hint="in:Red mug"/);
    assert.match(view, /- button \[ref=e\d+\] hint="icon:lucide-trash; in:Delete account"/);
    assert.equal(view.match(/\[ref=/g)?.length, 3);
    assert.doesNotMatch(view, /generic/);
    assert.match(view, /- heading "Shop" \[level=1\]\n/);
  });

  it("the second same-named button is clicked by ref; the trace keeps the model's decision", async () => {
    const { result, trace } = await run([
      (view) => ({ name: "click", input: { ref: refOf(view, /in:Red mug/) } }),
      { name: "assert_text", input: { text: "Cart: red" } },
      pass,
    ]);
    assert.equal(result.status, "passed");
    assert.match(result.steps[0]!.detail, /^Clicked button "Add to cart" \(#2\)/);
    assert.deepEqual(Object.keys(result.steps[0]!.input ?? {}), ["ref"]);
    const click = trace.turns.find((t) => t.decision?.name === "click")!;
    assert.deepEqual(Object.keys(click.decision!.input), ["ref"]);
  });

  it("an unnamed button hits the delete brake via its hint", async () => {
    const { seen } = await run([
      (view) => ({ name: "click", input: { ref: refOf(view, /lucide-trash/) } }),
      { name: "assert_text", input: { text: "Cart: empty" } },
      pass,
    ]);
    assert.match(seen[1]!, /^Blocked: ".*Delete account.*" was not run because it would delete/m);
  });

  it("a ref not on the page gives a descriptive error", async () => {
    const { seen } = await run([{ name: "click", input: { ref: "e999" } }, pass]);
    assert.match(seen[1]!, /No element with ref e999 on the page now/);
  });
});
