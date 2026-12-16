/**
 * Correctness guarantee for training data: a run is made with real Chromium + a local server + a fake
 * model, and the messages sent to the model at each decision are captured; the messages rebuilt from
 * the same run's trace must be identical. If the loop's way of building messages changes and the trace
 * or rebuild isn't updated, this test breaks.
 *
 * The run uses every part of the trace: look (screenshot), dialog event, failed action, failed check,
 * skipped repeat, page problem (5xx), rejected finishes and the step cache.
 * The CAPTCHA note (at opening and later) must come from the same place too.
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
  STEP_CACHE_ENABLED: "true",
  TRAINING_TRACE_ENABLED: "true",
  TRAINING_TRACES_DIR: "",
});
const { runFlow } = await import("../agent/loop");
const { rebuildConversation, normalizeAssistantBlock } = await import("./rebuild");
const { buildDataset } = await import("./dataset");
type RunFlowOptions = NonNullable<Parameters<typeof runFlow>[3]>;
type StepCache = NonNullable<RunFlowOptions["stepCache"]>;
type MessageParam = Anthropic.Messages.MessageParam;
type Call = { name: string; input?: Record<string, unknown> };

let server: Server;
let base: string;

before(async () => {
  server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    if (path === "/api/save") {
      res.writeHead(500);
      res.end();
      return;
    }
    if (path === "/api/order") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
      return;
    }
    if (path === "/busy") {
      // The site's rate limit: always 429 (browser/rate-limit.ts)
      res.writeHead(429, { "content-type": "text/html; charset=utf-8", "retry-after": "1" });
      res.end(
        `<!doctype html><title>Too many requests</title><h1>Slow down</h1><a href="/">Shop</a>`,
      );
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    if (path === "/checkout") {
      res.end(`<!doctype html><title>Checkout</title><h1>Checkout</h1>
        <label>Email <input name="email"></label>
        <label>Card number <input name="cardnumber" autocomplete="cc-number"></label>
        <button onclick="document.querySelector('h1').textContent = 'Order received'">Pay</button>`);
      return;
    }
    if (path === "/big") {
      // A realistically sized page for diff mode: a click only changes the total
      const rows = Array.from(
        { length: 25 },
        (_, i) => `<li>Product ${i + 1} ${100 + i},00 TL</li>`,
      );
      res.end(`<!doctype html><title>Big cart</title><h1>Big cart</h1><ul>${rows.join("")}</ul>
        <section aria-label="Totals"><p id="total">Toplam 3.000,00 TL</p></section>
        <button onclick="document.getElementById('total').textContent = 'Toplam 2.700,00 TL'">Apply coupon</button>
        <button onclick="confirm('Empty the cart?')">Empty cart</button>
        <button onclick="fetch('/api/save', { method: 'POST' })">Save</button>`);
      return;
    }
    if (path === "/double") {
      // The same handler bound twice: a single click sends the order twice
      res.end(`<!doctype html><title>Order</title><h1>Order</h1><button id="b">Place order</button>
        <script>
          const send = () => fetch('/api/order', { method: 'POST', body: '{"sku":"shirt"}' });
          document.getElementById('b').addEventListener('click', send);
          document.getElementById('b').addEventListener('click', () => send());
        </script>`);
      return;
    }
    if (path.startsWith("/recaptcha/")) {
      res.end(`<!doctype html><label><input type="checkbox"> I am not a robot</label>`);
      return;
    }
    if (path === "/inbox") {
      res.end(`<!doctype html><title>Check your inbox</title><h1>Check your email</h1>
        <p>We sent a confirmation link to your address.</p><a href="/">Shop</a>`);
      return;
    }
    if (path === "/verify") {
      res.end(`<!doctype html><title>Two-step verification</title><h1>Two-step verification</h1>
        <p>Enter the 6-digit code we sent to +1 *** *** 1234.</p><a href="/">Shop</a>`);
      return;
    }
    if (path === "/captcha") {
      res.end(`<!doctype html><title>Sign in</title><h1>Sign in</h1>
        <iframe title="reCAPTCHA" src="/recaptcha/api2/anchor?k=x&size=normal" width="304" height="78"></iframe>
        <a href="/">Shop</a>`);
      return;
    }
    if (path === "/cart") {
      res.end(`<!doctype html><title>Cart</title><h1>Cart</h1><p>Toplam 1.080,00 TL</p>
        <button onclick="confirm('Empty the cart?')">Empty cart</button>
        <button onclick="fetch('/api/save', { method: 'POST' })">Save</button>`);
      return;
    }
    res.end(`<!doctype html><title>Shop</title><h1>Shop</h1><a href="/cart">Cart</a>`);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});

after(() => new Promise<void>((r) => server.close(() => r())));

/** An in-memory step cache: the first run records, the second replays. */
function memoryCache(): StepCache {
  const store = new Map<string, Awaited<ReturnType<StepCache["get"]>>>();
  return {
    get: async (key) => store.get(key) ?? null,
    save: async (key, steps) => {
      store.set(key, steps);
    },
  } as StepCache;
}

/**
 * A fake model: on every call it keeps a copy of the messages sent to the model at that moment (the
 * loop later mutates messages in place) and calls the next tool.
 */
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
      content: [
        { type: "text", text: `Step ${n}.`, citations: null },
        { type: "tool_use", id: `toolu_${n}`, name: call.name, input: call.input ?? {} },
      ],
      usage: {
        input_tokens: 10,
        output_tokens: 5,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
    };
  }) as unknown as RunFlowOptions["decideFn"];
}

/**
 * Comparison format: prompt cache markers and SDK fields in model blocks aren't part of the training
 * data; the screenshot's content isn't in the trace (its position and order are compared).
 */
function comparable(messages: MessageParam[]): unknown {
  return messages.map((m) => ({
    role: m.role,
    content: (Array.isArray(m.content) ? m.content : [{ type: "text", text: m.content }]).map(
      (block) => {
        const b = { ...(block as unknown as Record<string, unknown>) };
        delete b.cache_control;
        if (m.role === "assistant") return normalizeAssistantBlock(b);
        if (b.type === "tool_result" && Array.isArray(b.content)) {
          b.content = (b.content as Array<Record<string, unknown>>).map((part) =>
            part.type === "image" ? { type: "image", data: "(image)" } : part,
          );
        }
        return b;
      },
    ),
  }));
}

async function run(
  calls: Call[],
  stepCache: StepCache,
  extra: Partial<RunFlowOptions> = {},
  path = "",
) {
  const seen: MessageParam[][] = [];
  let trace: RunTrainingTrace | undefined;
  const result = await runFlow(
    {
      runId: crypto.randomUUID(),
      baseUrl: `${base}${path}`,
      flow: { name: "cart", instructions: "Check the cart." },
    },
    undefined,
    undefined,
    {
      decideFn: model(calls, seen),
      stepCache,
      ...extra,
      onTrainingTrace: (t) => {
        trace = t;
      },
    },
  );
  assert.ok(trace, "a trace must be produced");
  return { result, seen, trace };
}

function assertSameAsModelSaw(seen: MessageParam[][], trace: RunTrainingTrace) {
  const rebuilt = rebuildConversation(trace);
  assert.equal(rebuilt.length, seen.length, "one rebuilt turn per model call");
  for (let i = 0; i < seen.length; i++) {
    assert.deepEqual(
      comparable(rebuilt[i]!.messages),
      comparable(seen[i]!),
      `tur ${i} (${rebuilt[i]!.turn.kind}): yeniden kurulan bağlam modelin gördüğünden farklı`,
    );
  }
  return rebuilt;
}

describe("conversation rebuilt from the trace = what the model saw", { timeout: 120_000 }, () => {
  const cache = memoryCache();

  it("identical for every turn kind; the turn after a look is marked", async () => {
    const { result, seen, trace } = await run(
      [
        { name: "click", input: { role: "link", name: "Cart" } },
        { name: "look", input: { reason: "first view of the cart" } },
        { name: "click", input: { role: "button", name: "Empty cart" } },
        { name: "click", input: { role: "button", name: "Does not exist" } },
        { name: "assert_text", input: { text: "Olmayan metin" } },
        { name: "assert_text", input: { text: "Olmayan metin" } },
        { name: "click", input: { role: "button", name: "Save" } },
        { name: "finish", input: { passed: true, summary: "All good." } },
        { name: "assert_text", input: { text: "Toplam" } },
        { name: "finish", input: { passed: true, summary: "All good." } },
        { name: "finish", input: { passed: true, summary: "All good." } },
        { name: "finish", input: { passed: true, summary: "All good." } },
      ],
      cache,
    );

    // Did the scenario really use every part (so the test doesn't fool itself)
    const kinds = trace.turns.map((t) => t.kind);
    assert.ok(kinds.includes("skipped_duplicate_check"));
    assert.ok(kinds.includes("finish_challenge"));
    assert.equal(kinds.at(-1), "finish");
    assert.ok(trace.turns.some((t) => t.screenshot));
    assert.ok(trace.turns.some((t) => t.browserEvents?.length));
    assert.ok(trace.turns.some((t) => t.pageProblems?.length));
    assert.ok(trace.turns.some((t) => t.kind === "model_step" && t.toolResult?.isError));
    assert.equal(result.status, "passed");

    const rebuilt = assertSameAsModelSaw(seen, trace);

    // The privacy scan shouldn't give false alarms on a real trace; targets must follow the rules
    const dataset = buildDataset([trace], { valRatio: 0 });
    assert.equal(dataset.report.runsUsed, 1, JSON.stringify(dataset.report.skipped));
    assert.deepEqual(
      dataset.train.map((e) => e.meta.tool),
      // "Empty cart" right after a look: the screenshot isn't in the trace, not a target
      ["click", "look", "click", "assert_text", "finish"],
    );
    assert.deepEqual(dataset.report.turnsNotTargeted, {
      image_not_stored: 1,
      failed_action: 1,
      failed_check_in_passed_run: 1,
      skipped_duplicate_check: 1,
      finish_challenge: 2,
    });
    const lookAt = rebuilt.findIndex((r) => r.turn.decision?.name === "look");
    assert.deepEqual(
      rebuilt.map((r, i) => r.missingImage === (i === lookAt + 1)),
      rebuilt.map(() => true),
      "only the turn right after look has the image in its context",
    );
  });

  it("the CAPTCHA note is identical at opening and later", async () => {
    const shop = await run(
      [
        { name: "goto", input: { url: "/captcha" } },
        { name: "switch_to_frame", input: { target: "reCAPTCHA" } },
        { name: "finish", input: { passed: false, summary: "Blocked by the CAPTCHA." } },
      ],
      memoryCache(),
    );
    assert.equal(shop.result.status, "error");
    assert.equal(shop.trace.outcome.incomplete?.reason, "captcha");
    assert.ok(shop.trace.turns.some((t) => t.captchaNote));
    assertSameAsModelSaw(shop.seen, shop.trace);

    const landing = await run(
      [
        { name: "click", input: { role: "link", name: "Shop" } },
        { name: "finish", input: { passed: true, summary: "All good." } },
      ],
      memoryCache(),
      {},
      "captcha",
    );
    assert.ok(landing.trace.initialCaptchaNote);
    assertSameAsModelSaw(landing.seen, landing.trace);
  });

  it("the email wall note is identical at opening and later", async () => {
    const shop = await run(
      [
        { name: "goto", input: { url: "/inbox" } },
        { name: "finish", input: { passed: false, summary: "Could not open the email." } },
      ],
      memoryCache(),
    );
    assert.equal(shop.result.status, "error");
    assert.equal(shop.trace.outcome.incomplete?.reason, "email_verification");
    assert.ok(shop.trace.turns.some((t) => t.emailWallNote && t.emailWall));
    assertSameAsModelSaw(shop.seen, shop.trace);

    const landing = await run(
      [
        { name: "click", input: { role: "link", name: "Shop" } },
        { name: "finish", input: { passed: true, summary: "All good." } },
      ],
      memoryCache(),
      {},
      "inbox",
    );
    assert.ok(landing.trace.initialEmailWallNote);
    assert.equal(landing.trace.initialEmailWall, true);
    assertSameAsModelSaw(landing.seen, landing.trace);
  });

  it("the SMS / 2FA wall note is identical at opening and later", async () => {
    const shop = await run(
      [
        { name: "goto", input: { url: "/verify" } },
        { name: "finish", input: { passed: false, summary: "Could not get the SMS code." } },
      ],
      memoryCache(),
    );
    assert.equal(shop.result.status, "error");
    assert.equal(shop.trace.outcome.incomplete?.reason, "sms_code");
    assert.ok(shop.trace.turns.some((t) => t.smsWallNote && t.smsWall));
    assertSameAsModelSaw(shop.seen, shop.trace);

    const landing = await run(
      [
        { name: "click", input: { role: "link", name: "Shop" } },
        { name: "finish", input: { passed: true, summary: "All good." } },
      ],
      memoryCache(),
      {},
      "verify",
    );
    assert.ok(landing.trace.initialSmsWallNote);
    assert.equal(landing.trace.initialSmsWall, true);
    assertSameAsModelSaw(landing.seen, landing.trace);
  });

  it("the rate limit (429) note is identical at opening and later", async () => {
    const shop = await run(
      [
        { name: "goto", input: { url: "/busy" } },
        { name: "finish", input: { passed: false, summary: "The page says slow down." } },
      ],
      memoryCache(),
    );
    assert.equal(shop.result.status, "error");
    assert.equal(shop.trace.outcome.incomplete?.reason, "rate_limited");
    const turn = shop.trace.turns.find((t) => t.rateLimitNote);
    assert.ok(turn?.rateLimit?.hits.some((h) => h.path === "/busy" && h.retryAfterMs === 1000));
    assertSameAsModelSaw(shop.seen, shop.trace);

    const landing = await run(
      [
        { name: "click", input: { role: "link", name: "Shop" } },
        { name: "finish", input: { passed: true, summary: "All good." } },
      ],
      memoryCache(),
      {},
      "busy",
    );
    assert.equal(landing.result.status, "passed");
    assert.ok(landing.trace.initialRateLimitNote);
    assert.equal(landing.trace.initialRateLimit?.waitedMs, 1000);
    assertSameAsModelSaw(landing.seen, landing.trace);
  });

  it("identical in a run with a double submission note and warning", async () => {
    const { seen, trace } = await run(
      [
        { name: "goto", input: { url: "/double" } },
        { name: "click", input: { role: "button", name: "Place order" } },
        { name: "finish", input: { passed: true, summary: "All good." } },
        { name: "finish", input: { passed: true, summary: "All good." } },
      ],
      memoryCache(),
    );
    assert.ok(
      trace.turns.some((t) => t.duplicateRequests?.[0]?.path === "/api/order"),
      "the trace must have the double submission",
    );
    assert.ok(trace.turns.some((t) => t.kind === "finish_challenge"));
    assertSameAsModelSaw(seen, trace);
  });

  it("identical in a run replayed from the step cache; replayed steps don't count as decisions", async () => {
    // The first run passed and its steps were cached; this run replays them with 0 tokens
    const { seen, trace } = await run(
      [
        { name: "assert_text", input: { text: "Toplam" } },
        // The replayed "Save" step's 5xx is reminded once before passed=true
        { name: "finish", input: { passed: true, summary: "All good." } },
        { name: "finish", input: { passed: true, summary: "All good." } },
      ],
      cache,
    );
    assert.equal(trace.turns.at(-1)!.kind, "finish");
    assert.ok(
      trace.turns.some((t) => t.kind === "step_cache"),
      "must be replayed from the cache",
    );
    assert.ok(trace.initialStaticContext.includes("Steps already replayed from cache"));
    const rebuilt = assertSameAsModelSaw(seen, trace);
    assert.ok(rebuilt.every((r) => r.turn.kind !== "step_cache"));
  });

  it("a real run typing a card and email: no raw values in the dataset, the run isn't dropped", async () => {
    const email = "ayse.yilmaz@example.com";
    const card = "4111 1111 1111 1111";
    const { trace } = await run(
      [
        { name: "goto", input: { url: "/checkout" } },
        { name: "fill", input: { role: "textbox", name: "Email", value: email } },
        { name: "fill", input: { role: "textbox", name: "Card number", value: card } },
        { name: "click", input: { role: "button", name: "Pay" } },
        { name: "assert_text", input: { text: "Order received" } },
        { name: "finish", input: { passed: true, summary: "Order works." } },
      ],
      memoryCache(),
    );
    const dataset = buildDataset([trace], { valRatio: 0 });
    assert.equal(dataset.report.runsUsed, 1, JSON.stringify(dataset.report.skipped));
    assert.equal(dataset.train.length, 6);
    const out = JSON.stringify(dataset.train);
    assert.ok(!out.includes(email), "the email must not be in the dataset");
    assert.ok(!out.includes("4111 1111 1111 1111") && !out.includes("4111111111111111"));
    // The address was replaced with a placeholder
    assert.ok(!out.includes("127.0.0.1"));
  });

  it("identical in page diff mode too; the trace has the full page and the diff sent to the model", async () => {
    const { seen, trace } = await run(
      [
        { name: "goto", input: { url: "/big" } },
        { name: "look", input: { reason: "first view" } },
        { name: "click", input: { role: "button", name: "Apply coupon" } },
        { name: "assert_text", input: { text: "2.700" } },
        { name: "click", input: { role: "button", name: "Empty cart" } },
        { name: "click", input: { role: "button", name: "Does not exist" } },
        { name: "assert_text", input: { text: "Olmayan metin" } },
        { name: "assert_text", input: { text: "Olmayan metin" } },
        { name: "click", input: { role: "button", name: "Save" } },
        { name: "goto", input: { url: "/cart" } },
        { name: "assert_text", input: { text: "Toplam" } },
        { name: "finish", input: { passed: true, summary: "All good." } },
        { name: "assert_text", input: { text: "Toplam" } },
        { name: "finish", input: { passed: true, summary: "All good." } },
        { name: "finish", input: { passed: true, summary: "All good." } },
        { name: "finish", input: { passed: true, summary: "All good." } },
      ],
      memoryCache(),
      { pageDiff: true },
    );
    const diffs = trace.turns.map((t) => t.pageDiff ?? "");
    assert.ok(
      diffs.some((d) => d.startsWith("Page changes since your last view")),
      "diff",
    );
    assert.ok(
      diffs.some((d) => d.startsWith("Page unchanged")),
      "unchanged",
    );
    assert.ok(
      trace.turns.every((t) => t.pageSnapshot.startsWith("URL: ")),
      "always full pages in the trace",
    );
    // Full page after moving to another page
    const afterCart = trace.turns.findIndex((t) =>
      t.pageSnapshot.split("\n")[0]!.endsWith("/cart"),
    );
    assert.ok(afterCart > 0 && trace.turns[afterCart]!.pageDiff === undefined);

    assertSameAsModelSaw(seen, trace);
    // In diff mode one moving cache marker per request (+ fixed context)
    for (const messages of seen) {
      const marks = messages
        .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
        .filter((b) => "cache_control" in b && b.cache_control);
      assert.equal(marks.length, 2);
    }
    const dataset = buildDataset([trace], { valRatio: 0 });
    assert.equal(dataset.report.runsUsed, 1, JSON.stringify(dataset.report.skipped));
  });

  it("canary (PAGE_DIFF_SHARE): the mode is chosen at run start and written to the trace", async () => {
    const calls = (): Call[] => [
      { name: "goto", input: { url: "/big" } },
      { name: "click", input: { role: "button", name: "Apply coupon" } },
      { name: "assert_text", input: { text: "2.700" } },
      ...Array.from({ length: 4 }, () => ({
        name: "finish",
        input: { passed: true, summary: "All good." },
      })),
    ];
    const before = process.env.PAGE_DIFF_SHARE;
    try {
      process.env.PAGE_DIFF_SHARE = "1";
      const on = await run(calls(), memoryCache());
      assert.equal(on.trace.pageDiffMode, true);
      assert.ok(
        on.trace.turns.some((t) => t.pageDiff !== undefined),
        "a diff went to the model",
      );
      assertSameAsModelSaw(on.seen, on.trace);

      process.env.PAGE_DIFF_SHARE = "0";
      const off = await run(calls(), memoryCache());
      assert.equal(off.trace.pageDiffMode, false, "off mode is written to the trace too");
      assert.ok(off.trace.turns.every((t) => t.pageDiff === undefined));
    } finally {
      if (before === undefined) delete process.env.PAGE_DIFF_SHARE;
      else process.env.PAGE_DIFF_SHARE = before;
    }
  });
});
