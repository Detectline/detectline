/**
 * Cassettes (record / replay): real Chromium + a local server. A run is recorded with a fake "real" model,
 * then replayed without a model on the same site opened on a different port with different UUIDs. When
 * the page changes, replay stops and says where it diverged.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import type { CassetteEntry } from "./cassette";

Object.assign(process.env, {
  ALLOW_PRIVATE_TARGETS: "true",
  HEADLESS: "true",
  AGENT_MAX_STEPS: "40",
  RUN_TIMEOUT_MS: "60000",
  STEP_CACHE_ENABLED: "false",
  TRAINING_TRACE_ENABLED: "false",
  TRAINING_TRACES_DIR: "",
});
const { runFlow } = await import("./loop");
const { firstDifference, recordingDecide, replayingDecide, ReplayMismatchError } =
  await import("./cassette");
type RunFlowOptions = NonNullable<Parameters<typeof runFlow>[3]>;
type Decide = NonNullable<RunFlowOptions["decideFn"]>;

/** A store showing a new order number (UUID) on every request. */
async function startShop(total: string): Promise<{ origin: string; close: () => Promise<void> }> {
  const server: Server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(
      path === "/cart"
        ? `<!doctype html><title>Cart</title><h1>Cart</h1><p>Order ${randomUUID()}</p><p>Toplam ${total}</p>`
        : `<!doctype html><title>Shop</title><h1>Shop</h1><a href="/cart">Cart</a>`,
    );
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { origin, close: () => new Promise<void>((r) => server.close(() => r())) };
}

/** The "real model" during recording: writes the full address (must be mapped to the new port on replay). */
function fakeModel(origin: string, calls: { n: number }): Decide {
  const script = [
    { name: "goto", input: { url: `${origin}/cart` } },
    { name: "assert_text", input: { text: "Toplam 1.080,00 TL" } },
    { name: "finish", input: { passed: true, summary: "The cart total is right." } },
  ];
  return (async () => {
    const call = script[calls.n++]!;
    return {
      id: `m${calls.n}`,
      type: "message",
      role: "assistant",
      model: "fake",
      stop_reason: "tool_use",
      stop_sequence: null,
      content: [{ type: "tool_use", id: `t${calls.n}`, name: call.name, input: call.input }],
      usage: {
        input_tokens: 100,
        output_tokens: 20,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
    };
  }) as unknown as Decide;
}

const job = (origin: string) => ({
  runId: randomUUID(),
  baseUrl: `${origin}/`,
  flow: { name: "cart", instructions: "Check the cart total." },
});

async function record(): Promise<CassetteEntry[]> {
  const shop = await startShop("1.080,00 TL");
  const entries: CassetteEntry[] = [];
  try {
    const result = await runFlow(job(shop.origin), undefined, undefined, {
      decideFn: recordingDecide(fakeModel(shop.origin, { n: 0 }), {
        scenario: "cart#1",
        origin: shop.origin,
        sink: (e) => entries.push(e),
      }),
    });
    assert.equal(result.status, "passed");
  } finally {
    await shop.close();
  }
  return entries;
}

describe("cassette: record and replay", { timeout: 120_000 }, () => {
  it("replays without a model on the same site opened on another port with other UUIDs", async () => {
    const entries = await record();
    assert.equal(entries.length, 3);
    // The site address is kept as a placeholder in the recording
    assert.doesNotMatch(JSON.stringify(entries), /127\.0\.0\.1:\d+/);

    const shop = await startShop("1.080,00 TL");
    try {
      const result = await runFlow(job(shop.origin), undefined, undefined, {
        decideFn: replayingDecide(entries, { scenario: "cart#1", origin: shop.origin }),
      });
      assert.equal(result.status, "passed");
      assert.deepEqual(
        result.steps.map((s) => s.action),
        ["goto", "assert_text", "finish"],
      );
      // The full address in the recording was mapped to the new site on replay
      assert.equal(result.steps[0]!.input?.url, `${shop.origin}/cart`);
      // Usage comes from the recording too: the cost report stays the same
      assert.equal(result.usage?.inputTokens, 300);
    } finally {
      await shop.close();
    }
  });

  it("when the page changes it stops, naming the scenario, call and line where it diverged", async () => {
    const entries = await record();
    const shop = await startShop("999,00 TL");
    try {
      await assert.rejects(
        runFlow(job(shop.origin), undefined, undefined, {
          decideFn: replayingDecide(entries, { scenario: "cart#1", origin: shop.origin }),
        }),
        (err: unknown) => {
          assert.ok(err instanceof ReplayMismatchError, String(err));
          assert.match(err.message, /^Replay diverged in cart#1 at model call 1:/);
          assert.match(err.message, /recorded: ".*Toplam 1\.080,00 TL"/);
          assert.match(err.message, /now: {6}".*Toplam 999,00 TL"/);
          return true;
        },
      );
    } finally {
      await shop.close();
    }
  });
});

describe("cassette: matching rules", () => {
  const msg = (text: string, image?: string) =>
    [
      {
        role: "user",
        content: [
          { type: "text", text },
          ...(image
            ? [{ type: "image", source: { type: "base64", media_type: "image/png", data: image } }]
            : []),
        ],
      },
    ] as never;

  it("screenshot bytes don't affect matching; the same request is answered in recording order", async () => {
    const entries: CassetteEntry[] = [];
    const sink = (e: CassetteEntry) => entries.push(e);
    const origin = "http://127.0.0.1:1111";
    let n = 0;
    const inner = (async () => ({ id: `r${n++}` })) as unknown as Decide;
    const rec = recordingDecide(inner, { scenario: "s", origin, sink });
    await rec("sys", msg("Page: x", "AAAA"), [], "m");
    await rec("sys", msg("Page: x", "AAAA"), [], "m");
    const play = replayingDecide(entries, { scenario: "s", origin: "http://127.0.0.1:2222" });
    assert.deepEqual(await play("sys", msg("Page: x", "BBBB"), [], "m"), { id: "r0" });
    assert.deepEqual(await play("sys", msg("Page: x", "CCCC"), [], "m"), { id: "r1" });
    await assert.rejects(
      play("sys", msg("Page: x"), [], "m"),
      /recording has no call 2|request differs/,
    );
  });

  it("another scenario's entry isn't used; the first differing line is shown", async () => {
    const entries: CassetteEntry[] = [];
    await recordingDecide((async () => ({ id: "a" })) as unknown as Decide, {
      scenario: "one",
      origin: "x",
      sink: (e) => entries.push(e),
    })("sys", msg("same"), [], "m");
    await assert.rejects(
      replayingDecide(entries, { scenario: "two", origin: "x" })("sys", msg("same"), [], "m"),
      /recording has no call 0 \(0 recorded\)/,
    );
    assert.equal(
      firstDifference("a\nb\nc", "a\nB\nc"),
      'line 2:\n  recorded: "b"\n  now:      "B"',
    );
  });
});
