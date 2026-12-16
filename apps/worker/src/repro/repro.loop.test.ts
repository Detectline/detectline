/**
 * The repro file end to end: a run is done with a fake model in real Chromium, a file is built from the
 * run's steps and actually run with Playwright Test.
 *
 * - On the buggy shop Detectline finds the VAT bug; the file fails at the same check with the same message.
 *   Once the bug is fixed the same file passes.
 * - A passing run's file passes.
 * - The file of a mobile run with dialog, tab, iframe, file upload and hover steps passes too (with the same
 *   phone profile).
 *
 * The file is written to a temporary folder in the worker directory so Playwright can find the
 * `@playwright/test` package, and deleted when the test ends.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, it } from "node:test";
import { buildReproSpec, type RunDevice } from "@detectline/shared";

Object.assign(process.env, {
  ALLOW_PRIVATE_TARGETS: "true",
  HEADLESS: "true",
  AGENT_MAX_STEPS: "40",
  RUN_TIMEOUT_MS: "90000",
  STEP_CACHE_ENABLED: "false",
  TRAINING_TRACE_ENABLED: "false",
  TRAINING_TRACES_DIR: "",
});
const { runFlow } = await import("../agent/loop");
type RunFlowOptions = NonNullable<Parameters<typeof runFlow>[3]>;
type Call = { name: string; input?: Record<string, unknown> };

const WORKER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const TMP_ROOT = path.join(WORKER_DIR, ".repro-tmp");
const PLAYWRIGHT_CLI = createRequire(import.meta.url).resolve("@playwright/test/cli");

let server: Server;
let base: string;
/** Whether the shop's VAT bug is on (VAT computed from the undiscounted subtotal). */
let vatBug = true;

const CART = (bug: boolean) => `<!doctype html><title>Cart</title><h1>Cart</h1>
<p>Linen shirt 1.000,00 TL</p>
<label>Kupon <input id="coupon"></label>
<button onclick="render(document.getElementById('coupon').value === 'TEST10')">Uygula</button>
<div id="totals"></div>
<script>
  const BUG = ${bug};
  const fmt = (n) => n.toLocaleString("tr-TR", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + " TL";
  function render(withCoupon) {
    const sub = 1000;
    const discount = withCoupon ? sub * 0.1 : 0;
    const vat = BUG ? sub * 0.2 : (sub - discount) * 0.2;
    document.getElementById("totals").innerHTML =
      "<div>Ara toplam " + fmt(sub) + "</div>" +
      "<div>İndirim " + fmt(discount) + "</div>" +
      "<div>KDV " + fmt(vat) + "</div>" +
      "<div>Genel toplam " + fmt(sub - discount + vat) + "</div>";
  }
  render(false);
</script>`;

const INTERACT = `<!doctype html><title>Interact</title><h1>Interact</h1>
<style>#menu ul { display: none } #menu:hover ul { display: block }</style>
<p id="status">Ready</p>
<nav id="menu"><button>Categories</button><ul><li>
  <a href="#shoes" onclick="document.getElementById('status').textContent = 'Shoes chosen'">Shoes</a>
</li></ul></nav>
<button onclick="if (confirm('Empty the cart?')) document.getElementById('status').textContent = 'Cart is empty'">Empty cart</button>
<button onclick="window.open('/pay', 'pay', 'width=400,height=400')">Pay</button>
<iframe src="/frame" title="Card form" width="300" height="120"></iframe>
<label>Avatar <input type="file" id="avatar"
  onchange="document.getElementById('status').textContent = 'File ' + this.files[0].name"></label>`;

const PAY = `<!doctype html><title>Bank</title><h1>3D Secure</h1>
<button onclick="window.opener.document.getElementById('status').textContent = 'Paid'; window.close()">Approve</button>`;

const FRAME = `<!doctype html><title>Card</title>
<label>Card holder <input id="holder"></label>
<button onclick="document.body.insertAdjacentText('beforeend', 'Card saved for ' + document.getElementById('holder').value)">Save card</button>`;

before(async () => {
  server = createServer((req, res) => {
    const p = new URL(req.url ?? "/", "http://x").pathname;
    const pages: Record<string, string> = {
      "/": `<!doctype html><title>Shop</title><h1>Shop</h1><a href="/cart">Cart</a> <a href="/interact">Interact</a>`,
      "/cart": CART(vatBug),
      "/interact": INTERACT,
      "/pay": PAY,
      "/frame": FRAME,
    };
    res.writeHead(pages[p] ? 200 : 404, { "content-type": "text/html; charset=utf-8" });
    res.end(pages[p] ?? "not found");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});

after(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  await rm(TMP_ROOT, { recursive: true, force: true });
});

function scripted(calls: Call[]): RunFlowOptions["decideFn"] {
  let n = 0;
  return (async () => {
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
        input_tokens: 1,
        output_tokens: 1,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
    };
  }) as unknown as RunFlowOptions["decideFn"];
}

async function runAndGenerate(calls: Call[], device: RunDevice = "desktop") {
  const job = {
    runId: randomUUID(),
    baseUrl: base,
    flow: { name: "repro", instructions: "Test it." },
    device,
  };
  const result = await runFlow(job, undefined, undefined, { decideFn: scripted(calls) });
  const repro = buildReproSpec({
    runId: job.runId,
    baseUrl: base,
    flowName: job.flow.name,
    status: result.status,
    steps: result.steps,
    summary: result.summary,
    device,
  });
  return { result, repro };
}

interface SpecRun {
  status: string;
  errors: string[];
}

/** Runs the file with Playwright Test; reads the result from the JSON report. */
async function runSpec(content: string): Promise<SpecRun> {
  const dir = path.join(TMP_ROOT, randomUUID());
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "repro.spec.ts"), content, "utf8");
  await writeFile(
    path.join(dir, "playwright.config.mjs"),
    `export default { testDir: ".", workers: 1, retries: 0, reporter: [["json", { outputFile: "report.json" }]] };\n`,
  );
  await new Promise<void>((resolve) => {
    execFile(
      process.execPath,
      [PLAYWRIGHT_CLI, "test", "--config", "playwright.config.mjs"],
      { cwd: dir, env: { ...process.env, BASE_URL: base }, timeout: 240_000 },
      () => resolve(),
    );
  });
  const report = JSON.parse(await readFile(path.join(dir, "report.json"), "utf8"));
  const results: Array<{ status: string; errors: Array<{ message?: string }> }> = [];
  const walk = (suite: {
    suites?: unknown[];
    specs?: Array<{ tests: Array<{ results: typeof results }> }>;
  }) => {
    for (const s of suite.specs ?? []) for (const t of s.tests) results.push(...t.results);
    for (const child of suite.suites ?? []) walk(child as typeof suite);
  };
  walk(report);
  assert.equal(
    results.length,
    1,
    `expected a single test result: ${JSON.stringify(report.errors ?? [])}`,
  );
  // Color codes are stripped
  // eslint-disable-next-line no-control-regex
  const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
  return {
    status: results[0]!.status,
    errors: results[0]!.errors.map((e) => strip(e.message ?? "")),
  };
}

const CART_CALLS: Call[] = [
  { name: "click", input: { role: "link", name: "Cart" } },
  { name: "fill", input: { role: "textbox", name: "Kupon", value: "TEST10" } },
  { name: "click", input: { role: "button", name: "Uygula" } },
  { name: "click", input: { role: "button", name: "Does not exist" } },
  { name: "check_amount", input: { label: "Ara toplam", formula: "1000" } },
  { name: "check_amount", input: { label: "KDV", formula: "(1000-1000*0.10)*0.20" } },
  { name: "assert_text", input: { text: "Genel toplam" } },
];

describe("the repro file really runs", { timeout: 600_000 }, () => {
  it("buggy shop: the file fails at the same check with the same message; passes once the bug is fixed", async () => {
    vatBug = true;
    const { result, repro } = await runAndGenerate([
      ...CART_CALLS,
      { name: "finish", input: { passed: false, summary: "VAT is computed before the discount." } },
      { name: "finish", input: { passed: false, summary: "VAT is computed before the discount." } },
    ]);
    assert.equal(result.status, "failed");
    const failedCheck = result.steps.find((s) => s.action === "check_amount" && !s.ok);
    assert.ok(failedCheck, "the run must find the VAT bug");
    const runMessage = failedCheck.detail.replace(/^Error: /, "");

    const broken = await runSpec(repro.content);
    assert.equal(broken.status, "failed");
    assert.equal(broken.errors.length, 1, broken.errors.join("\n---\n"));
    assert.ok(
      broken.errors[0]!.includes(runMessage),
      `dosyanın hatası koşununkiyle aynı olmalı.\nkoşu: ${runMessage}\ndosya: ${broken.errors[0]}`,
    );

    vatBug = false;
    const fixed = await runSpec(repro.content);
    assert.equal(fixed.status, "passed", fixed.errors.join("\n---\n"));
  });

  it("a passing run's file passes as a regression test", async () => {
    vatBug = false;
    const { result, repro } = await runAndGenerate([
      ...CART_CALLS,
      { name: "finish", input: { passed: true, summary: "Cart works." } },
    ]);
    assert.equal(result.status, "passed");
    const run = await runSpec(repro.content);
    assert.equal(run.status, "passed", run.errors.join("\n---\n"));
  });

  it("dialog, tab, iframe, file upload and hover steps are repeated on mobile", async () => {
    const { result, repro } = await runAndGenerate(
      [
        { name: "click", input: { role: "link", name: "Interact" } },
        { name: "hover", input: { role: "button", name: "Categories" } },
        { name: "click", input: { role: "link", name: "Shoes" } },
        { name: "assert_text", input: { text: "Shoes chosen" } },
        { name: "click", input: { role: "button", name: "Empty cart" } },
        { name: "assert_text", input: { text: "Cart is empty" } },
        { name: "click", input: { role: "button", name: "Pay" } },
        { name: "click", input: { role: "button", name: "Approve" } },
        { name: "assert_text", input: { text: "Paid" } },
        { name: "switch_to_frame", input: { target: "Card form" } },
        { name: "fill", input: { role: "textbox", name: "Card holder", value: "Test User" } },
        { name: "click", input: { role: "button", name: "Save card" } },
        { name: "assert_text", input: { text: "Card saved for Test User" } },
        { name: "switch_to_frame", input: { target: "main" } },
        { name: "upload_file", input: { role: "button", name: "Avatar", kind: "image" } },
        { name: "assert_text", input: { text: "File detectline-sample.png" } },
        { name: "finish", input: { passed: true, summary: "Everything works." } },
      ],
      "galaxy_s24",
    );
    assert.equal(result.status, "passed", JSON.stringify(result.steps.filter((s) => !s.ok)));
    assert.match(repro.content, /"isMobile":true/);
    const run = await runSpec(repro.content);
    assert.equal(run.status, "passed", run.errors.join("\n---\n"));
  });
});
