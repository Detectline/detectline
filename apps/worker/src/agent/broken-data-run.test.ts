/** Broken data in a run: only written to the trace, masked; what the model sees and the result don't change. */
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { RunTrainingTrace } from "@detectline/shared";

Object.assign(process.env, {
  ALLOW_PRIVATE_TARGETS: "true",
  HEADLESS: "true",
  STEP_CACHE_ENABLED: "false",
  TRAINING_TRACE_ENABLED: "true",
  TRAINING_TRACES_DIR: "",
});
const { runFlow } = await import("./loop");
const { falseAlarmReport, reviewCard } = await import("../training/false-alarms");
type DecideFn = NonNullable<NonNullable<Parameters<typeof runFlow>[3]>["decideFn"]>;

let server: Server;
let baseUrl = "";
before(async () => {
  server = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><title>Shop</title><h1>Cart</h1>
      <p>Total: NaN TL</p><p>Total: NaN TL</p>
      <p>ayse.yilmaz@example.com [object Object] ${"x ".repeat(80)}</p>
      <label>Coupon <input id=c oninput="o.textContent='Code: ' + c.value"></label><p id=o></p>
      <a href="/next?token=abc">Next</a>${req.url!.startsWith("/next") ? "<p>Hello undefined</p>" : ""}`);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});
after(() => new Promise<void>((r) => server.close(() => r())));

const CALLS = [
  { name: "fill", input: { role: "textbox", name: "Coupon", value: "{{ mine }}" } },
  { name: "click", input: { role: "link", name: "Next" } },
  { name: "finish", input: { passed: true, summary: "All good." } },
];

async function run(collectTrainingTrace: boolean) {
  const seen: string[] = [];
  let trace: RunTrainingTrace | undefined;
  let n = 0;
  const decideFn = (async (system: string, messages: unknown) => {
    seen.push(JSON.stringify([system, messages]));
    const call = CALLS[Math.min(n++, CALLS.length - 1)]!;
    return {
      content: [{ type: "tool_use", id: `t${n}`, ...call }],
      usage: { input_tokens: 1, output_tokens: 1 },
    };
  }) as unknown as DecideFn;
  const result = await runFlow(
    { runId: crypto.randomUUID(), baseUrl, flow: { name: "t", instructions: "Check the cart." } },
    undefined,
    undefined,
    { decideFn, collectTrainingTrace, onTrainingTrace: (t) => void (trace = t) },
  );
  return { result, seen, trace };
}

describe("broken data measurement in a run", { timeout: 120_000 }, () => {
  it("written to the trace, masked; the model and result don't change", async () => {
    const on = await run(true);
    const off = await run(false);
    assert.deepEqual(on.seen, off.seen);
    assert.equal(on.result.status, off.result.status);
    assert.ok(!JSON.stringify(on.result).includes("brokenData"));
    assert.equal(off.trace, undefined);

    const found = RunTrainingTrace.parse(on.trace).brokenData!;
    const of = (kind: string) => found.filter((f) => f.kind === kind);
    // The same text on the same page once; again on a new page, with the path without query
    assert.deepEqual(
      of("number").map((f) => [f.path, f.text]),
      [
        ["/", "Total: NaN TL"],
        ["/next", "Total: NaN TL"],
      ],
    );
    assert.deepEqual(of("empty"), [
      { kind: "empty", text: "Hello undefined", path: "/next", step: of("empty")[0]!.step },
    ]);
    assert.ok(of("empty")[0]!.step > 0);
    assert.equal(of("number")[0]!.step, 0);
    // A template the agent typed isn't a finding
    assert.deepEqual(of("template"), []);
    const object = of("object")[0]!;
    assert.ok(object.text.length <= 80);
    assert.ok(!JSON.stringify(found).includes("ayse.yilmaz"));
    assert.ok(!JSON.stringify(found).includes("token"));
  });

  it("visible on the review card and in the report", async () => {
    const { trace } = await run(true);
    assert.ok(reviewCard(trace!).findings.some((f) => f.includes("broken data (number)")));
    const passed = { ...trace!, outcome: { ...trace!.outcome, status: "passed" as const } };
    const { brokenData: _none, ...old } = trace!;
    const r = falseAlarmReport([passed, old]).brokenData;
    assert.equal(r.measured, 1);
    assert.equal(r.rows.find((x) => x.kind === "number")?.passed, 1);
    assert.match(r.rows.find((x) => x.kind === "number")!.examples[0]!, /Total: NaN TL/);
  });
});
