/**
 * The effect of visual findings on the loop: real Chromium + a local server + a fake model. Findings stay in
 * the view every turn (Layout/Visibility) and are reminded once at finish; a run without findings doesn't
 * change at all.
 */
import assert from "node:assert/strict";
import type Anthropic from "@anthropic-ai/sdk";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import type { RunDevice, RunTrainingTrace } from "@detectline/shared";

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

let server: Server;
let base: string;

const HEAD = `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><title>Shop</title></head><body>`;

before(async () => {
  server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    if (path === "/invisible") {
      // The total is in the page's text but written white on a white background
      res.end(`${HEAD}<h1>Cart</h1><p>Subtotal: $20.00</p>
        <p style="color:#fff"><strong>Total: $20.00</strong></p></body></html>`);
      return;
    }
    if (path === "/wide") {
      res.end(
        `${HEAD}<h1>Cart</h1><table style="width:640px"><tr><td>Linen shirt</td></tr></table></body></html>`,
      );
      return;
    }
    res.end(`${HEAD}<h1>Cart</h1><p style="color:#999">Subtotal: $20.00</p>
      <p><strong>Total: $20.00</strong></p></body></html>`);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => new Promise<void>((r) => server.close(() => r())));

/** A fake model calling finish in order; on each call it stores the text of the last user message. */
function model(finishes: boolean[], seen: string[]): RunFlowOptions["decideFn"] {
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
    const passed = finishes[n++];
    if (passed === undefined) throw new Error("Fake model: the scenario ran out");
    return {
      id: `msg_${n}`,
      type: "message",
      role: "assistant",
      model: "fake",
      stop_reason: "tool_use",
      stop_sequence: null,
      content: [
        {
          type: "tool_use",
          id: `toolu_${n}`,
          name: "finish",
          input: { passed, summary: passed ? "Cart looks fine." : "The total is invisible." },
        },
      ],
      usage: { input_tokens: 10, output_tokens: 5 },
    };
  }) as unknown as RunFlowOptions["decideFn"];
}

async function run(path: string, finishes: boolean[], device?: RunDevice) {
  const seen: string[] = [];
  let trace: RunTrainingTrace | undefined;
  const result = await runFlow(
    {
      runId: crypto.randomUUID(),
      baseUrl: `${base}${path}`,
      flow: { name: "cart", instructions: "Check the cart." },
      ...(device ? { device } : {}),
    },
    undefined,
    undefined,
    {
      decideFn: model(finishes, seen),
      onTrainingTrace: (t) => {
        trace = t;
      },
    },
  );
  return { seen, trace: trace!, result };
}

describe("visual findings in the loop", { timeout: 120_000 }, () => {
  it("invisible total: a Visibility line in the view, reminded once at passed=true, written to the trace", async () => {
    const { seen, trace, result } = await run("/invisible", [true, false]);
    assert.match(seen[0]!, /^Visibility: users can't read these texts: "Total: \$20\.00"/m);
    assert.ok(!seen[0]!.includes("visual problems were measured"), "the warning only at finish");
    assert.match(
      seen[1]!,
      /These visual problems were measured in the browser.*On \/invisible users can't read the text "Total: \$20\.00": its color is almost the same as its background \(contrast 1\.0:1\)/s,
    );
    assert.equal(result.status, "failed");
    assert.deepEqual(
      trace.turns.map((t) => t.kind),
      ["finish_challenge", "finish"],
    );
    assert.deepEqual(
      trace.visualFindings?.map((f) => [f.kind, f.path, f.text]),
      [["low_contrast", "/invisible", "Total: $20.00"]],
    );
  });

  it("accepted if the model is sure and says passed=true again", async () => {
    const { seen, result } = await run("/invisible", [true, true]);
    assert.equal(seen.length, 2);
    assert.equal(result.status, "passed");
  });

  it("a finding is evidence: passed=false isn't treated as without evidence and challenged", async () => {
    const { seen, result } = await run("/invisible", [false]);
    assert.equal(seen.length, 1);
    assert.equal(result.status, "failed");
  });

  it("on mobile the horizontal overflow finding is shown at finish", async () => {
    const { seen, trace } = await run("/wide", [true, true], "galaxy_s24");
    assert.match(seen[1]!, /On \/wide the page is \d+px wide but the screen is 360px/);
    assert.equal(trace.visualFindings?.[0]?.kind, "layout_overflow");
    assert.equal(trace.visualFindings?.[0]?.screenWidth, 360);
  });

  it("a clean page (including faint but readable text): no warning, no findings field in the trace", async () => {
    const { seen, trace, result } = await run("/", [true]);
    assert.equal(seen.length, 1);
    assert.equal(result.status, "passed");
    assert.equal(trace.visualFindings, undefined);
  });
});
