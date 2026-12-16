/**
 * Dataset rules, one by one with synthetic traces: which runs are included, which decisions become
 * targets, dedup, privacy, the address placeholder, the per-repository split and file read/write.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { RunTrainingTrace, type TrainingTraceTurn } from "@detectline/shared";
import { buildDataset, findPrivacyLeak, PLACEHOLDER_HOST, PLACEHOLDER_REPO } from "./dataset";
import { readTraceDir, writeDataset } from "./dataset-io";

const NOW = "2026-11-22T10:00:00.000Z";

type TurnSpec = {
  kind: TrainingTraceTurn["kind"];
  tool?: string;
  input?: Record<string, unknown>;
  error?: boolean;
  page?: string;
  extra?: Partial<TrainingTraceTurn>;
};

let toolUseSeq = 0;
function turn(spec: TurnSpec, turnIndex: number): TrainingTraceTurn {
  const id = `toolu_${++toolUseSeq}`;
  const tool = spec.tool ?? (spec.kind === "finish" ? "finish" : "click");
  const input = spec.input ?? { role: "button", name: "Add" };
  return {
    turnIndex,
    kind: spec.kind,
    startedAt: NOW,
    durationMs: 5,
    pageSnapshot: spec.page ?? `URL: https://shop.example.net/cart\n- heading "Cart" [level=1]`,
    ...(spec.kind === "terminal"
      ? { assistantContent: [{ type: "text", text: "I stop." }] }
      : {
          assistantContent: [
            { type: "thinking", thinking: "Plan the step.", signature: "sig" },
            { type: "text", text: "Next." },
            { type: "tool_use", id, name: tool, input },
          ],
          decision: { toolUseId: id, name: tool, input },
          toolResult: { text: spec.error ? "Error: not found" : "Done", isError: !!spec.error },
        }),
    ...spec.extra,
  };
}

function trace(
  specs: TurnSpec[],
  over: Partial<RunTrainingTrace> & { status?: RunTrainingTrace["outcome"]["status"] } = {},
): RunTrainingTrace {
  const { status = "passed", ...rest } = over;
  return RunTrainingTrace.parse({
    schemaVersion: 1,
    runId: randomUUID(),
    capturedAt: NOW,
    model: "claude-haiku-5-5",
    systemPromptVersion: "p1",
    toolSchemaVersion: "t1",
    systemPrompt: "You test web apps.",
    toolDefinitions: [{ name: "click" }, { name: "finish" }],
    baseUrl: "https://shop.example.net/",
    flow: { name: "cart", instructions: "Check the cart." },
    initialStaticContext: "Flow: cart\nInstructions: Check the cart.",
    projectContextIncluded: false,
    githubRepo: "acme/shop",
    turns: specs.map(turn),
    outcome: {
      status,
      summary: "Done.",
      stepCount: specs.length,
      hadSensitiveInputs: false,
      redactionCount: 0,
    },
    ...rest,
  });
}

const OK_RUN: TurnSpec[] = [
  { kind: "model_step" },
  { kind: "finish", input: { passed: true, summary: "ok" } },
];

describe("buildDataset: run selection", () => {
  it("passed is included; failed only with a confirmed_bug label; false_alarm never", () => {
    const passed = trace(OK_RUN);
    const failed = trace(OK_RUN, { status: "failed" });
    const confirmed = trace(OK_RUN, { status: "failed", flow: { name: "b", instructions: "B" } });
    const falseAlarm = trace(OK_RUN, { flow: { name: "c", instructions: "C" } });
    const { report, train, val } = buildDataset([passed, failed, confirmed, falseAlarm], {
      labels: { [confirmed.runId]: "confirmed_bug", [falseAlarm.runId]: "false_alarm" },
      valRatio: 0,
    });
    assert.equal(report.runsUsed, 2);
    assert.deepEqual(report.skipped, { failed_unlabeled: 1, false_alarm: 1 });
    assert.deepEqual(
      new Set([...train, ...val].map((e) => e.meta.runId)),
      new Set([passed.runId, confirmed.runId]),
    );
    assert.ok(train.filter((e) => e.meta.runId === confirmed.runId).every((e) => e.meta.label));
  });

  it("error, cancelled, without finish (time/step limit) and traces without prompts aren't included", () => {
    const noPrompt = trace(OK_RUN);
    delete noPrompt.systemPrompt;
    const { report } = buildDataset([
      trace(OK_RUN, { status: "error" }),
      trace(OK_RUN, { status: "cancelled" }),
      trace([{ kind: "model_step" }, { kind: "model_step" }], { status: "failed" }),
      trace([{ kind: "model_step" }], { flow: { name: "x", instructions: "X" } }),
      noPrompt,
    ]);
    assert.equal(report.runsUsed, 0);
    assert.deepEqual(report.skipped, {
      status_error: 1,
      status_cancelled: 1,
      failed_unlabeled: 1,
      no_finish: 1,
      missing_prompt: 1,
    });
  });

  it("prompt / tool version, model and repository filters", () => {
    const runs = [
      trace(OK_RUN),
      trace(OK_RUN, { systemPromptVersion: "p0", flow: { name: "a", instructions: "A" } }),
      trace(OK_RUN, { toolSchemaVersion: "t0", flow: { name: "b", instructions: "B" } }),
      trace(OK_RUN, { model: "claude-opus-5-5", flow: { name: "c", instructions: "C" } }),
      trace(OK_RUN, { githubRepo: "Secret/Repo", flow: { name: "d", instructions: "D" } }),
    ];
    const { report } = buildDataset(runs, {
      promptVersions: ["p1"],
      toolVersions: ["t1"],
      models: ["claude-haiku-5-5"],
      excludeRepos: ["secret/repo"],
    });
    assert.equal(report.runsUsed, 1);
    assert.deepEqual(report.skipped, {
      prompt_version: 1,
      tool_version: 1,
      model: 1,
      excluded_repo: 1,
    });
  });

  it("without --model Sonnet / Opus runs aren't taken (they can't be rebuilt exactly)", () => {
    const runs = [
      trace(OK_RUN),
      trace(OK_RUN, { model: "claude-sonnet-5-5", flow: { name: "s", instructions: "S" } }),
      trace(OK_RUN, { model: "claude-opus-5-5", flow: { name: "o", instructions: "O" } }),
    ];
    const { report } = buildDataset(runs, {});
    assert.equal(report.runsUsed, 1);
    assert.equal(report.skipped.model, 2);
    // Taken if asked for explicitly
    assert.equal(buildDataset(runs, { models: ["claude-opus-5-5"] }).report.runsUsed, 1);
  });
});

describe("buildDataset: target selection", () => {
  const specs: TurnSpec[] = [
    { kind: "step_cache", extra: { assistantContent: undefined } },
    { kind: "model_step" },
    { kind: "model_step", error: true },
    { kind: "model_step", tool: "assert_text", input: { text: "x" }, error: true },
    { kind: "skipped_duplicate_check", tool: "assert_text", input: { text: "x" }, error: true },
    { kind: "finish_challenge", tool: "finish", input: { passed: true } },
    { kind: "model_step", tool: "look", input: {}, extra: { screenshot: shot() } },
    { kind: "model_step", tool: "assert_text", input: { text: "y" } },
    { kind: "finish", input: { passed: true, summary: "ok" } },
  ];

  function shot() {
    return { width: 10, height: 10, bytes: 1, sha256: "a".repeat(64) };
  }

  it("in a passing run: successful steps and finish; the rest are counted with reasons", () => {
    const { train, report } = buildDataset([trace(specs)], { valRatio: 0 });
    assert.deepEqual(
      train.map((e) => [e.meta.turnIndex, e.meta.tool]),
      [
        [1, "click"],
        [6, "look"],
        [8, "finish"],
      ],
    );
    assert.deepEqual(report.turnsNotTargeted, {
      failed_action: 1,
      failed_check_in_passed_run: 1,
      skipped_duplicate_check: 1,
      finish_challenge: 1,
      image_not_stored: 1,
    });
  });

  it("in a confirmed bug run the check that found the bug is a target; a failed action isn't", () => {
    const t = trace(specs, { status: "failed" });
    const { train } = buildDataset([t], { labels: { [t.runId]: "confirmed_bug" }, valRatio: 0 });
    assert.deepEqual(
      train.map((e) => e.meta.turnIndex),
      [1, 3, 6, 8],
    );
  });

  it("example format: no thinking in context, unsigned thinking in the target; complete meta fields", () => {
    const t = trace(OK_RUN);
    const [first, second] = buildDataset([t], { valRatio: 0 }).train;
    assert.ok(first && second);
    assert.equal(first.system, "You test web apps.");
    assert.equal(first.tools.length, 2);
    assert.deepEqual(first.target.content, [
      { type: "thinking", thinking: "Plan the step." },
      { type: "text", text: "Next." },
      {
        type: "tool_use",
        id: t.turns[0]!.decision!.toolUseId,
        name: "click",
        input: { role: "button", name: "Add" },
      },
    ]);
    const history = second.messages.find((m) => m.role === "assistant");
    assert.ok(history && Array.isArray(history.content));
    assert.ok(history.content.every((b) => b.type !== "thinking"));
    assert.equal(second.messages.at(-1)!.role, "user");
    assert.deepEqual(Object.keys(first.meta).sort(), [
      "capturedAt",
      "model",
      "outcome",
      "repo",
      "runId",
      "schemaVersion",
      "systemPromptVersion",
      "tool",
      "toolSchemaVersion",
      "turnIndex",
    ]);
    assert.match(first.meta.repo, /^[0-9a-f]{16}$/);
  });
});

describe("buildDataset: dedup", () => {
  it("the same task and decision sequence once; the flow cap keeps the newest", () => {
    const a = trace(OK_RUN, { capturedAt: "2026-11-01T00:00:00.000Z" });
    const sameAsA = trace(OK_RUN, { capturedAt: "2026-11-02T00:00:00.000Z" });
    const { report: dedupe, train } = buildDataset([a, sameAsA], { valRatio: 0 });
    assert.deepEqual(dedupe.skipped, { duplicate: 1 });
    assert.ok(
      train.every((e) => e.meta.runId === sameAsA.runId),
      "the newest is kept",
    );

    // Different PRs (different first context), same flow
    const runs = [1, 2, 3, 4].map((d) =>
      trace(OK_RUN, {
        capturedAt: `2026-11-0${d}T00:00:00.000Z`,
        initialStaticContext: `PR ${d}\nFlow: cart`,
      }),
    );
    const capped = buildDataset(runs, { maxPerFlow: 2, valRatio: 0 });
    assert.deepEqual(capped.report.skipped, { over_flow_cap: 2 });
    assert.deepEqual(
      new Set(capped.train.map((e) => e.meta.runId)),
      new Set([runs[3]!.runId, runs[2]!.runId]),
    );
  });
});

describe("buildDataset: privacy and address", () => {
  it("a run with an email, phone or card number that escaped masking is dropped entirely", () => {
    const leaks = [
      "Contact: ali.veli@example.com",
      "Telefon 0532 123 45 67",
      "Card 4111 1111 1111 1111",
    ].map((leak, i) =>
      trace(
        [
          { kind: "model_step", page: `URL: https://shop.example.net/\n- text: ${leak}` },
          { kind: "finish", input: { passed: true, summary: "ok" } },
        ],
        { flow: { name: `f${i}`, instructions: `F${i}` } },
      ),
    );
    const { report, train, val } = buildDataset([...leaks, trace(OK_RUN)], { valRatio: 0 });
    assert.deepEqual(report.skipped, { privacy: 3 });
    assert.equal(report.runsUsed, 1);
    assert.doesNotMatch(JSON.stringify([...train, ...val]), /ali\.veli|0532|4111/);
  });

  it("masked values don't count as leaks", () => {
    assert.equal(
      findPrivacyLeak(["[REDACTED_EMAIL]", "****1111", "[REDACTED_PHONE]", "1.080,00 TL"]),
      null,
    );
  });

  it("the site address and repository name become placeholders; kept with --keep-hosts", () => {
    const t = trace(
      [
        { kind: "model_step", tool: "goto", input: { url: "https://shop.example.net/cart" } },
        { kind: "finish", input: { passed: true, summary: "ok" } },
      ],
      { initialStaticContext: "Repository: acme/shop\nFlow: cart" },
    );
    const normalized = JSON.stringify(buildDataset([t], { valRatio: 0 }).train);
    assert.doesNotMatch(normalized, /shop\.example\.net|acme\/shop/);
    assert.match(normalized, new RegExp(`https://${PLACEHOLDER_HOST.replace(".", "\\.")}/cart`));
    assert.ok(normalized.includes(`Repository: ${PLACEHOLDER_REPO}`));
    const kept = JSON.stringify(buildDataset([t], { valRatio: 0, normalizeHosts: false }).train);
    assert.match(kept, /shop\.example\.net/);
  });
});

describe("buildDataset: training / validation split", () => {
  it("examples of the same repository always land on the same side; the result is deterministic", () => {
    const runs = Array.from({ length: 40 }, (_, i) =>
      [0, 1].map((k) =>
        trace(OK_RUN, {
          githubRepo: `acme/repo-${i}`,
          flow: { name: `f${k}`, instructions: `Flow ${k}` },
        }),
      ),
    ).flat();
    const a = buildDataset(runs, { valRatio: 0.3 });
    const b = buildDataset(runs, { valRatio: 0.3 });
    assert.deepEqual(
      a.val.map((e) => e.meta.runId),
      b.val.map((e) => e.meta.runId),
    );
    const trainRepos = new Set(a.train.map((e) => e.meta.repo));
    assert.ok(a.val.length > 0 && a.train.length > 0);
    assert.ok(a.val.every((e) => !trainRepos.has(e.meta.repo)));
    assert.equal(a.report.trainRepos + a.report.valRepos, 40);
  });
});

describe("file read / write", () => {
  it("skips broken lines and repeated runIds; writes the output", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "dl-traces-"));
    const out = await mkdtemp(path.join(tmpdir(), "dl-dataset-"));
    try {
      const t = trace(OK_RUN);
      await writeFile(path.join(dir, `${t.runId}.jsonl`), `${JSON.stringify(t)}\n`);
      await writeFile(path.join(dir, "copy.jsonl"), `${JSON.stringify(t)}\nnot json\n{"a":1}\n`);
      await writeFile(path.join(dir, "notes.txt"), "ignored");
      const read = await readTraceDir(dir);
      assert.equal(read.files, 2);
      assert.equal(read.traces.length, 1);
      assert.equal(read.duplicateRunIds, 1);
      assert.equal(read.invalidLines, 2);

      const result = buildDataset(read.traces, { valRatio: 0 });
      const files = await writeDataset(out, result, { files: read.files });
      const lines = (await readFile(files.train, "utf8")).trim().split("\n");
      assert.equal(lines.length, result.train.length);
      assert.deepEqual(JSON.parse(lines[0]!), JSON.parse(JSON.stringify(result.train[0])));
      assert.equal(await readFile(files.val, "utf8"), "");
      const report = JSON.parse(await readFile(files.report, "utf8"));
      assert.equal(report.files, 2);
      assert.equal(report.train, result.train.length);
    } finally {
      await rm(dir, { recursive: true, force: true });
      await rm(out, { recursive: true, force: true });
    }
  });
});
