/**
 * Payment provider notes in the loop: no note enters the first prompt on a page without payments; when the
 * iyzico form opens the notes come once with that observation, with a warning added if the form is from the
 * live environment; if a card for a provider not traced on the page is requested, the notes come with the
 * tool result. On a live form no test card/OTP is given and the card field isn't typed into; the sandbox
 * form isn't affected.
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

const checkout = (host: string) => `<!doctype html><title>Checkout</title><h1>Checkout</h1>
  <div id="iyzipay-checkout-form" class="responsive"></div>
  <label>Card number <input autocomplete="cc-number"></label>
  <script src="https://${host}/checkoutform/v2/bundle.js"></script>`;
const PAGES: Record<string, string> = {
  "/": `<!doctype html><title>Shop</title><h1>Shop</h1><a href="/checkout">Checkout</a><a href="/live">Live checkout</a>`,
  "/checkout": checkout("sandbox-static.iyzipay.com"),
  "/live": checkout("static.iyzipay.com"),
};

before(async () => {
  server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    res.writeHead(PAGES[path] ? 200 : 404, { "content-type": "text/html; charset=utf-8" });
    res.end(PAGES[path] ?? "not found");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => new Promise<void>((r) => server.close(() => r())));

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
      baseUrl: `${base}/`,
      flow: { name: "test", instructions: "Pay for the order." },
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
const finish = { name: "finish", input: { passed: true, summary: "Works." } };

describe("payment provider notes in the loop", { timeout: 120_000 }, () => {
  it("when the payment form opens the iyzico notes come once and are written to the trace", async () => {
    const { seen, trace } = await run([
      link("Checkout"),
      { name: "goto", input: { url: "/" } },
      link("Checkout"),
      finish,
    ]);
    // First prompt: no payment, no note
    assert.match(seen[0]!, /Provider notes:\n\(none yet: a payment provider's notes are added/);
    assert.doesNotMatch(seen[0]!, /## iyzico/);
    // The first observation where the form appears
    assert.match(seen[1]!, /Payment provider detected on this page: iyzico/);
    assert.match(seen[1]!, /iyzico Mock 3D-Secure Processing Page/);
    assert.doesNotMatch(seen[1]!, /live servers/);
    // Not added again when it comes back
    assert.doesNotMatch(seen[3]!, /Payment provider detected/);
    const noted = trace.turns.filter((t) => t.providerNotes?.length);
    assert.equal(noted.length, 1);
    assert.match(noted[0]!.providerNotes![0]!, /Provider notes:\n## iyzico/);
  });

  it("warns not to pay on a live iyzico form", async () => {
    const { seen } = await run([link("Live checkout"), finish]);
    assert.match(seen[1]!, /Payment provider detected on this page: iyzico/);
    assert.match(seen[1]!, /comes from iyzico's live servers.*Do not enter card details/s);
  });

  it("a card for a provider not traced on the page brings its notes with the tool result", async () => {
    const { seen } = await run([
      { name: "get_test_card", input: { provider: "paytr", scenario: "success" } },
      { name: "get_test_card", input: { provider: "paytr", scenario: "success" } },
      finish,
    ]);
    assert.match(seen[1]!, /"expect":"Approved\. On the 3D Secure test page click Gönder\."/);
    assert.match(seen[1]!, /Provider notes:\n## paytr/);
    assert.doesNotMatch(seen[2]!, /Provider notes:/);
  });

  it("on a live form the test card, OTP and card number are refused; after leaving the form too", async () => {
    const { seen, trace } = await run([
      link("Live checkout"),
      { name: "get_test_card", input: { provider: "iyzico", scenario: "success" } },
      { name: "get_otp", input: { provider: "iyzico" } },
      {
        name: "fill",
        input: { role: "textbox", name: "Card number", value: "5528790000000008" },
      },
      { name: "goto", input: { url: "/" } },
      { name: "get_test_card", input: { provider: "iyzico", scenario: "success" } },
      finish,
    ]);
    for (const i of [2, 3, 4, 6]) {
      assert.match(
        seen[i]!,
        /Refused: the iyzico payment form on this page comes from iyzico's live/,
      );
    }
    // Card data never went to the model or into the field
    assert.ok(seen.every((s) => !/5528790000000008|"otp"/.test(s)));
    assert.equal(
      trace.turns.some((t) => JSON.stringify(t).includes("5528790000000008")),
      false,
    );
  });

  it("the test card and card field work on a sandbox form", async () => {
    const { seen } = await run([
      link("Checkout"),
      { name: "get_test_card", input: { provider: "iyzico", scenario: "success" } },
      {
        name: "fill",
        input: { role: "textbox", name: "Card number", value: "5528790000000008" },
      },
      finish,
    ]);
    assert.match(seen[2]!, /"number":/);
    assert.match(seen[3]!, /Typed into textbox "Card number"/);
    assert.ok(seen.every((s) => !/Refused:/.test(s)));
  });
});
