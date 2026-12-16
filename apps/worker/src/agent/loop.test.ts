/**
 * Agent loop integration test: real Chromium + a local HTTP server + a fake model.
 * No API key, Redis or api needed.
 */
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import type { RunTrainingTrace } from "@detectline/shared";

// env.ts reads some values on import: must be set before the loop module.
// dotenv doesn't override existing variables, so the root .env doesn't affect tests.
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
const { SYSTEM } = await import("./prompt");
const { toolDefinitions } = await import("./tools");
const { UsageMeter } = await import("./usage");
type RunFlowOptions = NonNullable<Parameters<typeof runFlow>[3]>;

type ScriptedCall = { name: string; input?: Record<string, unknown> } | Error;

/** A fake model returning the given tool calls in order; an `Error` item is thrown like an API error. */
function scriptedDecide(calls: ScriptedCall[]): RunFlowOptions["decideFn"] {
  let n = 0;
  return (async () => {
    const call = calls[n++];
    if (!call) throw new Error("Fake model: the scenario ran out");
    if (call instanceof Error) throw call;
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

let server: Server;
let baseUrl: string;

before(async () => {
  server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<!doctype html><title>Shop</title><h1>Sepet</h1><p>Toplam 1.080,00 TL</p>");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});

after(() => new Promise<void>((r) => server.close(() => r())));

function job() {
  return {
    runId: crypto.randomUUID(),
    baseUrl,
    flow: { name: "test", instructions: "Check the cart total." },
  };
}

describe("runFlow", { timeout: 120_000 }, () => {
  it("after FinishChallenge turns step numbers still match the array order", async () => {
    let trace: RunTrainingTrace | undefined;
    const result = await runFlow(job(), undefined, undefined, {
      decideFn: scriptedDecide([
        { name: "assert_text", input: { text: "Olmayan metin" } },
        { name: "finish", input: { passed: true, summary: "All good." } },
        { name: "finish", input: { passed: false, summary: "Missing text." } },
        { name: "finish", input: { passed: false, summary: "Missing text." } },
      ]),
      onTrainingTrace: (t) => {
        trace = t;
      },
    });

    assert.equal(result.status, "failed");
    assert.deepEqual(
      result.steps.map((s) => [s.index, s.action]),
      [
        [0, "assert_text"],
        [1, "finish"],
      ],
    );
    assert.ok(trace);
    assert.deepEqual(
      trace.turns.map((t) => t.kind),
      ["model_step", "finish_challenge", "finish_challenge", "finish"],
    );
    assert.equal(trace.turns.at(-1)!.stepIndex, 1);
    // The trace is self-contained: the prompt and tool definitions are in it
    assert.equal(trace.systemPrompt, SYSTEM);
    assert.equal(trace.toolDefinitions?.length, toolDefinitions.length);
  });

  it("a run ending in a model error produces a trace too and the last step number doesn't clash", async () => {
    let trace: RunTrainingTrace | undefined;
    const options: RunFlowOptions = {
      steps: [],
      decideFn: scriptedDecide([
        { name: "assert_text", input: { text: "Olmayan metin" } },
        { name: "assert_text", input: { text: "Olmayan metin" } }, // skipped, produces no step
        { name: "wait_for", input: { text: "Sepet" } },
        new Error("Anthropic API unavailable"),
      ]),
      onTrainingTrace: (t) => {
        trace = t;
      },
    };

    await assert.rejects(runFlow(job(), undefined, undefined, options), /API unavailable/);

    const steps = options.steps!;
    assert.deepEqual(
      steps.map((s) => [s.index, s.action]),
      [
        [0, "assert_text"],
        [1, "wait_for"],
        [2, "error"],
      ],
    );
    assert.ok(trace, "an error run must produce a trace too");
    assert.equal(trace.outcome.status, "error");
    assert.deepEqual(
      trace.turns.map((t) => [t.kind, t.stepIndex]),
      [
        ["model_step", 0],
        ["skipped_duplicate_check", undefined],
        ["model_step", 1],
      ],
    );
  });

  it("a model repeating the same check without progress is stopped; the problem found isn't lost", async () => {
    const repeat = (text: string, n: number) =>
      Array.from({ length: n }, () => ({ name: "assert_text", input: { text } }));
    const failed = await runFlow(job(), undefined, undefined, {
      decideFn: scriptedDecide(repeat("Olmayan metin", 1 + 6)),
    });
    assert.equal(failed.status, "failed");
    assert.deepEqual(
      failed.steps.map((s) => s.action),
      ["assert_text", "repeating_checks"],
    );
    assert.match(failed.summary, /^Problems found: .*Olmayan metin.*kept repeating/);

    // Without problems it's error (the agent's fault)
    const stuck = await runFlow(job(), undefined, undefined, {
      decideFn: scriptedDecide(repeat("Sepet", 1 + 6)),
    });
    assert.equal(stuck.status, "error");
    assert.equal(stuck.steps.at(-1)!.action, "repeating_checks");
    assert.match(stuck.summary, /stopped before finishing/);
  });

  it("the test stops when the model budget runs out and the selected model is used", async () => {
    const models: string[] = [];
    const scripted = scriptedDecide([
      { name: "assert_text", input: { text: "Olmayan metin" } },
      { name: "assert_text", input: { text: "Olmayan metin 2" } },
      { name: "finish", input: { passed: true, summary: "All good." } },
    ])!;
    const decideFn = (async (...args: Parameters<NonNullable<RunFlowOptions["decideFn"]>>) => {
      models.push(args[3] ?? "");
      return scripted(...args);
    }) as RunFlowOptions["decideFn"];
    // One call at Opus prices (10 input + 5 output tokens) ~$0.00014: the budget is less than one call
    const meter = new UsageMeter("claude-opus-5-5");
    const result = await runFlow({ ...job(), modelBudgetUsd: 0.0001 }, meter, undefined, {
      decideFn,
    });
    assert.deepEqual(models, ["claude-opus-5-5"]);
    // A failed check is evidence: failed even though it ended at the limit
    assert.equal(result.status, "failed");
    assert.equal(result.steps.at(-1)!.action, "budget");
    assert.match(result.summary, /spending limit/);
  });

  it("an undefined tool doesn't count as a successful step", async () => {
    const result = await runFlow(job(), undefined, undefined, {
      collectTrainingTrace: false,
      decideFn: scriptedDecide([
        { name: "teleport", input: {} },
        { name: "finish", input: { passed: false, summary: "Could not continue." } },
        // Asked once because no check showed a problem; the model insists
        { name: "finish", input: { passed: false, summary: "Could not continue." } },
      ]),
    });
    assert.equal(result.steps[0]!.ok, false);
    assert.match(result.steps[0]!.detail, /Unknown tool: teleport/);
  });

  it("a problem not shown with a check is questioned once; the test passes if the model withdraws", async () => {
    const result = await runFlow(job(), undefined, undefined, {
      collectTrainingTrace: false,
      decideFn: scriptedDecide([
        { name: "finish", input: { passed: false, summary: "The total might be wrong." } },
        { name: "finish", input: { passed: true, summary: "Everything I checked was correct." } },
      ]),
    });
    // The question produces no step; the run passes when the model withdraws
    assert.equal(result.status, "passed");
  });

  it("video: a run that found a problem keeps its video, a passing run's is deleted", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "dl-loop-video-"));
    try {
      const kept: Array<{ file: string; status: string }> = [];
      const video = {
        dir,
        onVideo: (file: string, status: string) => {
          kept.push({ file, status });
        },
      };
      const failed = await runFlow(job(), undefined, undefined, {
        collectTrainingTrace: false,
        video,
        decideFn: scriptedDecide([
          { name: "finish", input: { passed: false, summary: "Total is wrong." } },
          // Asked once because no check showed a problem; the model insists
          { name: "finish", input: { passed: false, summary: "Total is wrong." } },
        ]),
      });
      assert.equal(failed.status, "failed");
      assert.equal(kept.length, 1);
      assert.equal(kept[0]!.status, "failed");
      assert.ok((await stat(kept[0]!.file)).size > 0, "the kept video file must not be empty");

      const passed = await runFlow(job(), undefined, undefined, {
        collectTrainingTrace: false,
        video,
        decideFn: scriptedDecide([
          { name: "finish", input: { passed: true, summary: "Total is correct." } },
        ]),
      });
      assert.equal(passed.status, "passed");
      assert.equal(kept.length, 1, "a passing run's video must not be given to the caller");
      // Only the kept (failed) video stays in the directory; the passing run's was deleted
      assert.deepEqual(await readdir(dir), [path.basename(kept[0]!.file)]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("changed files go to the model and are written to the training trace in structured form", async () => {
    let trace: RunTrainingTrace | undefined;
    let firstPrompt = "";
    const finish = scriptedDecide([
      // A PR test can't finish without saying how the change was verified: sent back once
      { name: "finish", input: { passed: true, summary: "Cart total is correct." } },
      {
        name: "finish",
        input: {
          passed: true,
          summary: "Cart total is correct.",
          pr_change: "The coupon now applies to the subtotal; the cart showed it.",
        },
      },
    ])!;
    const result = await runFlow(
      {
        ...job(),
        github: {
          installationId: 1,
          repo: "org/shop",
          prNumber: 7,
          prTitle: "Small fixes",
          prBody: "",
          headSha: "abc123",
          changedFiles: [
            { path: "src/cart/applyCoupon.ts", status: "modified", additions: 12, deletions: 3 },
          ],
          changedFilesTotal: 1,
        },
      },
      undefined,
      undefined,
      {
        decideFn: (async (system, messages, tools) => {
          const first = messages[0]!.content;
          if (!firstPrompt && Array.isArray(first) && first[0]?.type === "text") {
            firstPrompt = first[0].text;
          }
          return finish(system, messages, tools);
        }) as RunFlowOptions["decideFn"],
        onTrainingTrace: (t) => {
          trace = t;
        },
      },
    );

    assert.equal(result.status, "passed");
    // The first finish was turned back, the second accepted
    assert.equal(trace?.turns.filter((t) => t.kind === "finish_challenge").length, 1);
    assert.ok(firstPrompt.includes("- modified src/cart/applyCoupon.ts (+12 -3)"));
    assert.ok(trace);
    assert.deepEqual(trace.changedFiles, [
      { path: "src/cart/applyCoupon.ts", status: "modified", additions: 12, deletions: 3 },
    ]);
    assert.equal(trace.changedFilesTotal, 1);
    assert.ok(trace.initialStaticContext.includes("src/cart/applyCoupon.ts"));
  });

  it("the look screenshot goes to the model for one turn, is uploaded to the step, only metadata goes to the trace", async () => {
    let trace: RunTrainingTrace | undefined;
    // The loop mutates messages in place: copy the current state on every call
    const seen: string[] = [];
    const uploads: number[] = [];
    const inner = scriptedDecide([
      { name: "look", input: { reason: "first view of the cart" } },
      { name: "assert_text", input: { text: "Sepet" } },
      { name: "finish", input: { passed: true, summary: "Cart looks fine." } },
    ]);
    const result = await runFlow(job(), undefined, undefined, {
      decideFn: (async (system, messages, tools) => {
        seen.push(JSON.stringify(messages));
        return inner!(system, messages, tools);
      }) as RunFlowOptions["decideFn"],
      onScreenshot: async (stepIndex, png) => {
        assert.equal(png.subarray(1, 4).toString(), "PNG");
        uploads.push(stepIndex);
        return `shot-${stepIndex}`;
      },
      onTrainingTrace: (t) => {
        trace = t;
      },
    });

    assert.equal(result.status, "passed");
    // The 2nd call (right after the look) has the image, in the 3rd a note has replaced it
    assert.match(seen[1]!, /"type":"image".*"media_type":"image\/png"/);
    assert.doesNotMatch(seen[2]!, /"type":"image"/);
    assert.match(seen[2]!, /\(earlier screenshot removed\)/);

    assert.deepEqual(uploads, [0]);
    assert.equal(result.steps[0]!.action, "look");
    assert.equal(result.steps[0]!.ok, true);
    assert.equal(result.steps[0]!.screenshotKey, "shot-0");

    assert.ok(trace);
    const shot = trace.turns[0]!.screenshot;
    assert.ok(shot);
    assert.equal(shot.width, 1280);
    assert.equal(shot.height, 800);
    assert.equal(shot.key, "shot-0");
    assert.ok(shot.bytes > 0);
    assert.equal(trace.turns[1]!.screenshot, undefined);
    // The image itself (base64 PNG) isn't in the trace
    assert.doesNotMatch(JSON.stringify(trace), /iVBORw0KGgo/);
  });
});
