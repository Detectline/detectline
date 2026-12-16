/** The run process: even if the page process crashes, the worker and other tests aren't affected (real Chromium). */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import type { RunTrainingTrace, StepResult } from "@detectline/shared";
import type { RunProcessOptions } from "./run-process";

const tmp = mkdtempSync(path.join(os.tmpdir(), "dl-run-process-test-"));
Object.assign(process.env, {
  ALLOW_PRIVATE_TARGETS: "true",
  HEADLESS: "true",
  RUN_TIMEOUT_MS: "60000",
  STEP_CACHE_ENABLED: "false",
  TRAINING_TRACE_ENABLED: "true",
  TRAINING_TRACES_DIR: "",
  TMPDIR: tmp,
  TMP: tmp,
  TEMP: tmp,
  ANTHROPIC_API_KEY: "parent-secret-key",
  INTERNAL_API_TOKEN: "parent-secret-token",
  REDIS_URL: "redis://parent-secret",
});
const { runInProcess, crashKind, CRASHED_SUMMARY, OVERDUE_SUMMARY } = await import("./run-process");
const { findFfmpeg } = await import("./browser/video-repair");

const SECRET = "Sup3r-Secret-9xQ";
const { UsageMeter } = await import("./agent/usage");
const { ModelCapacityError } = await import("./agent/model-gate");

let server: Server;
let origin = "";
before(async () => {
  server = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    const floodAfter = (ms: number) => `<script>setTimeout(() => {
      const s = 'y'.repeat(3e6);
      setInterval(() => { for (let i = 0; i < 20; i++) console.error(s + i); }, 10);
    }, ${ms})</script>`;
    const flood = floodAfter(1500);
    // Filled frames in the video: on Windows ffmpeg dies when Node dies, leaving only the parts written to
    // disk (256 KB); the page produces images for a few seconds first
    const moving = `<b id="n" style="font-size:180px">0</b><script>let i = 0;
      setInterval(() => { n.textContent = ++i; document.body.style.background = "hsl(" + i * 9 + ",80%,50%)"; }, 40);
      </script>`;
    // The code appears on the page before the first turn and is typed into the field only later (the mask must be retroactive)
    const secret = `<p>Your code: ${SECRET}</p><label>Password <input id="pw"></label>
      <p id="echo"></p><script>
      pw.addEventListener("input", () => {
        echo.textContent = "Typed " + pw.value;
        ${flood.replace(/<\/?script>/g, "")}
      });</script>`;
    const extra =
      {
        "/flood": flood,
        "/secret": secret,
        "/moving": moving,
        "/moving-flood": moving + floodAfter(9000),
      }[req.url ?? ""] ?? "";
    res.end(`<!doctype html><title>Shop</title><h1>Cart</h1>${extra}`);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
});

type Call = { name: string; input: Record<string, unknown> };
const CHECK: Call = { name: "assert_text", input: { text: "Cart" } };
const DONE: Call = { name: "finish", input: { passed: true, summary: "All good." } };

/** A fake model returning the given decisions in order (runs in the main process). */
function model(calls: Call[], delayMs = 0): NonNullable<RunProcessOptions["decideFn"]> {
  let n = 0;
  return (async () => {
    await new Promise((r) => setTimeout(r, delayMs));
    const call = calls[Math.min(n++, calls.length - 1)]!;
    return {
      id: `m${n}`,
      type: "message",
      role: "assistant",
      model: "fake",
      stop_reason: "tool_use",
      stop_sequence: null,
      content: [{ type: "tool_use", id: `t${n}`, ...call }],
      usage: { input_tokens: 10, output_tokens: 5 },
    };
  }) as unknown as NonNullable<RunProcessOptions["decideFn"]>;
}

function start(over: Partial<RunProcessOptions> & { path?: string } = {}) {
  const { path: pagePath = "/", ...rest } = over;
  const steps: StepResult[] = [];
  const meter = new UsageMeter("claude-haiku-5-5");
  const events: unknown[] = [];
  const shots: Buffer[] = [];
  const videos: string[] = [];
  const traces: RunTrainingTrace[] = [];
  const result = runInProcess({
    job: {
      runId: crypto.randomUUID(),
      baseUrl: `${origin}${pagePath}`,
      flow: { name: "t", instructions: "Check the cart." },
    },
    meter,
    steps,
    hardLimitMs: 60_000,
    decideFn: model([CHECK, DONE]),
    onEvent: async (e) => void events.push(e),
    onScreenshot: async (_i, png) => {
      shots.push(png);
      return "shot-key";
    },
    onTrainingTrace: (t) => void traces.push(t),
    onVideo: (f) => void videos.push(f),
    ...rest,
  });
  return { result, steps, meter, events, shots, videos, traces };
}

/** Temporary folders left by runs. */
const leftovers = () => readdirSync(tmp).filter((n) => n.startsWith("detectline-run-"));

describe("run process", { timeout: 180_000 }, () => {
  it("the result, steps, events, trace and spending reach the main process; no temp files remain", async () => {
    const r = start();
    const result = await r.result;
    assert.equal(result.status, "passed");
    assert.equal(r.traces[0]!.outcome.crash, undefined);
    assert.deepEqual(
      r.steps.map((s) => s.action),
      ["assert_text", "finish"],
    );
    assert.equal(r.traces.length, 1);
    assert.equal(r.traces[0]!.turns.length, 2);
    assert.equal(result.trainingTraceKey, `${r.traces[0]!.runId}.jsonl`);
    assert.ok(r.events.length >= 4);
    assert.equal(r.meter.modelCalls, 2);
    assert.equal(result.usage?.modelCalls, 2);
    assert.deepEqual(leftovers(), []);
  });

  it("the screenshot and video reach the main process, the video isn't deleted with the temp files", async () => {
    const videoDir = path.join(tmp, "video");
    const r = start({
      videoDir,
      decideFn: model([
        { name: "assert_text", input: { text: "Missing" } },
        { name: "finish", input: { passed: false, summary: "Missing text." } },
      ]),
    });
    assert.equal((await r.result).status, "failed");
    assert.equal(r.shots[0]?.subarray(1, 4).toString(), "PNG");
    assert.equal(r.videos.length, 1);
    assert.ok(readdirSync(videoDir).length >= 1);
  });

  it("no trace is collected if asked, even if the process crashes", async () => {
    const r = start({ collectTrainingTrace: false });
    await r.result;
    assert.equal(r.traces.length, 0);
    const crashed = start({
      path: "/flood",
      heapMb: 256,
      collectTrainingTrace: false,
      decideFn: model([CHECK, { name: "wait_for", input: { text: "Cart" } }], 1_000),
    });
    await assert.rejects(crashed.result, { message: CRASHED_SUMMARY });
    assert.equal(crashed.traces.length, 0);
    assert.equal(crashed.steps.at(-1)?.action, "error");
  });

  it("if the page crashes the process: error right away, steps stop, the test next to it passes", async () => {
    const started = Date.now();
    const bad = start({
      path: "/flood",
      heapMb: 256,
      decideFn: model([CHECK, { name: "wait_for", input: { text: "Cart" } }], 1_000),
    });
    const good = start({ decideFn: model([CHECK, CHECK, CHECK, DONE], 2_000) });
    await assert.rejects(bad.result, { message: CRASHED_SUMMARY });
    assert.ok(Date.now() - started < 55_000, "the time limit wasn't waited out");
    assert.equal(bad.steps[0]?.action, "assert_text");
    assert.ok(bad.meter.modelCalls >= 1);
    // Where it stopped: the last step; why: the crash kind in the trace
    const last = bad.steps.at(-1)!;
    assert.deepEqual([last.action, last.ok, last.detail], ["error", false, CRASHED_SUMMARY]);
    assert.equal(bad.traces.length, 1, "the trace is completed from the main process's copy");
    const trace = bad.traces[0]!;
    assert.equal(trace.outcome.status, "error");
    assert.equal(trace.outcome.crash?.kind, "heap_oom");
    assert.equal(trace.outcome.crash?.afterSteps, bad.steps.length - 1);
    assert.equal(trace.outcome.stepCount, bad.steps.length);
    assert.ok(trace.turns.length >= 1);
    assert.equal(trace.turns[0]!.decision?.name, "assert_text");
    assert.match(trace.turns[0]!.pageSnapshot, /Cart/);
    assert.equal((await good.result).status, "passed");
    assert.deepEqual(leftovers(), []);
  });

  it("secret values are masked in a crashed run's trace, including ones learned later", async () => {
    const r = start({
      path: "/secret",
      heapMb: 256,
      decideFn: model(
        [
          CHECK,
          { name: "fill", input: { role: "textbox", name: "Password", value: SECRET } },
          { name: "wait_for", input: { text: "Typed" } },
          { name: "wait_for", input: { text: "Cart" } },
        ],
        1_000,
      ),
    });
    await assert.rejects(r.result, { message: CRASHED_SUMMARY });
    const trace = r.traces[0]!;
    assert.ok(trace.turns.length >= 2);
    // The first turn's page had the code (not recorded yet): masked in the trace
    assert.match(trace.turns[0]!.pageSnapshot, /Your code: \[REDACTED/);
    assert.equal(JSON.stringify(trace).includes(SECRET), false);
    assert.equal(JSON.stringify(r.steps).includes(SECRET), false);
    assert.equal(trace.outcome.hadSensitiveInputs, true);
  });

  it("a crashed run's partial video is repaired and arrives", async () => {
    const videoDir = path.join(tmp, "crash-video");
    const r = start({
      path: "/moving-flood",
      heapMb: 256,
      videoDir,
      decideFn: model([CHECK, { name: "wait_for", input: { text: "Cart" } }], 1_000),
    });
    await assert.rejects(r.result, { message: CRASHED_SUMMARY });
    assert.equal(r.videos.length, 1);
    const file = r.videos[0]!;
    assert.ok(statSync(file).size > 0);
    const ffmpeg = findFfmpeg();
    if (!ffmpeg) return;
    assert.match(file, /\.repaired\.webm$/);
    // The repaired file's duration is known (it isn't in the partial file)
    const info = await new Promise<string>((resolve) =>
      execFile(ffmpeg, ["-hide_banner", "-i", file], (_err, _out, err) => resolve(err)),
    );
    assert.match(info, /Duration: 00:00:\d\d\.\d+/);
    assert.deepEqual(readdirSync(videoDir), [path.basename(file)]);
  });

  it(
    "a timed-out run's video arrives too: ffmpeg is closed last",
    { skip: process.platform !== "linux" },
    async () => {
      const videoDir = path.join(tmp, "overdue-video");
      const r = start({
        path: "/moving",
        videoDir,
        hardLimitMs: 6_000,
        decideFn: model([CHECK, DONE], 30_000),
      });
      await assert.rejects(r.result, { message: OVERDUE_SUMMARY });
      assert.equal(r.videos.length, 1);
      const info = await new Promise<string>((resolve) =>
        execFile(findFfmpeg()!, ["-hide_banner", "-i", r.videos[0]!], (_e, _o, err) =>
          resolve(err),
        ),
      );
      // All the seconds before the shutdown are in the video (if ffmpeg had been killed the file would be empty)
      const seconds = Number(/Duration: 00:00:(\d\d\.\d+)/.exec(info)?.[1]);
      assert.ok(seconds >= 3, `video ${seconds} sn`);
    },
  );

  it("crash kind", () => {
    const base = { overdue: false, code: null, signal: null, stderr: "" };
    assert.equal(crashKind({ ...base, overdue: true, signal: "SIGKILL" }), "overdue");
    assert.equal(
      crashKind({
        ...base,
        code: 134,
        stderr: "FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory",
      }),
      "heap_oom",
    );
    assert.equal(crashKind({ ...base, signal: "SIGKILL" }), "killed");
    assert.equal(crashKind({ ...base, code: 1 }), "exit");
  });

  it("a process past its time is killed", async () => {
    const r = start({ hardLimitMs: 6_000, decideFn: model([CHECK, DONE], 30_000) });
    const started = Date.now();
    await assert.rejects(r.result, { message: OVERDUE_SUMMARY });
    assert.ok(Date.now() - started < 20_000);
    assert.equal(r.traces[0]?.outcome.crash?.kind, "overdue");
    assert.equal(r.steps.at(-1)?.detail, OVERDUE_SUMMARY);
    assert.deepEqual(leftovers(), []);
  });

  it("model errors and capacity errors come with the same message, and the trace too", async () => {
    const capacity = start({
      decideFn: (async () => {
        throw new ModelCapacityError();
      }) as unknown as NonNullable<RunProcessOptions["decideFn"]>,
    });
    await assert.rejects(capacity.result, /over capacity.*run it again/);
    assert.equal(capacity.traces[0]?.outcome.status, "error");
    const failed = start({
      decideFn: (async () => {
        throw new Error("Anthropic API unavailable");
      }) as unknown as NonNullable<RunProcessOptions["decideFn"]>,
    });
    await assert.rejects(failed.result, /Anthropic API unavailable/);
  });

  it(
    "the main process's secrets aren't in the run process's environment, no processes are left behind",
    { skip: process.platform !== "linux" },
    async () => {
      const { readFileSync } = await import("node:fs");
      const { markedPids } = await import("./run-process");
      const { RUN_MARK } = await import("./run-protocol");
      let mark = "";
      let envs: string[] = [];
      const inner = model([CHECK, DONE]);
      const r = start({
        decideFn: (async (...args: Parameters<typeof inner>) => {
          mark ||= leftovers()[0]!;
          envs = markedPids(mark).map((p) => readFileSync(`/proc/${p}/environ`, "latin1"));
          return inner(...args);
        }) as typeof inner,
      });
      await r.result;
      assert.ok(envs.length >= 2, "the run process and the browser");
      assert.ok(envs.every((e) => e.includes(`${RUN_MARK}=${mark}`)));
      assert.ok(envs.every((e) => !e.includes("parent-secret")));
      assert.deepEqual(markedPids(mark), []);
    },
  );
});
