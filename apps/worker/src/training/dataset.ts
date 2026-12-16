/**
 * Produces an SFT dataset (JSONL) from training traces. It doesn't train; it only produces files.
 *
 * Each example is one model decision: the context is the conversation the model actually saw at that
 * decision (training/rebuild.ts), and the target is the decision itself.
 *
 * Run selection:
 * - `passed` runs are included. A `failed` run is included only if it's `confirmed_bug` in the label
 *   file (whether the problem was real isn't in the trace, it's in the api's database). Runs labeled
 *   `false_alarm` are never included. `error` / `cancelled` are never included.
 * - The run must end with an accepted `finish`: timeouts and step limits aren't included.
 * - The system prompt and tool definitions must be in the trace (otherwise the context can't be rebuilt exactly).
 * - Optional prompt / tool version, model and repository filters.
 *
 * Target selection (they stay in the context but aren't taught):
 * - step_cache steps never (the model didn't produce them).
 * - Rejected finishes (finish_challenge), skipped repeat checks, terminal turns.
 * - Failed actions (like element not found: the model's mistake).
 * - Failed checks if the run is `passed` (the model later corrected its own wrong expectation); in a
 *   `failed` (confirmed problem) run the check that found the problem is a target.
 * - A turn whose screenshot isn't in the trace (right after a look).
 *
 * Dedup: the same repository, task (first context) and decision sequence once; at most `maxPerFlow`
 * runs per repository + flow instructions (the newest). So the model doesn't memorize a single site.
 *
 * Privacy: traces are already masked. Every text in the output goes through the pattern-based secret
 * and personal data rules once more; if anything is caught the whole run is dropped (not masked and
 * kept: a run the masking missed isn't trusted). The tested site's address and the repository name are
 * replaced with fixed placeholders (deterministic; the data stays instructive).
 *
 * The training / validation split is by repository: runs of the same site aren't split across both.
 */
import { createHash } from "node:crypto";
import type Anthropic from "@anthropic-ai/sdk";
import type {
  RunTrainingTrace,
  TrainingRunLabel as RunLabel,
  TrainingRunLabels as RunLabels,
  TrainingTraceTurn,
} from "@detectline/shared";
import { isCheckTool } from "../agent/conversation";
import { PersonalDataScrubber } from "../privacy/personal";
import { scrubSensitiveText } from "../privacy/scrub";
import { normalizeAssistantBlock, rebuildConversation } from "./rebuild";

export interface DatasetOptions {
  labels?: RunLabels;
  /** All if empty. */
  promptVersions?: string[];
  toolVersions?: string[];
  models?: string[];
  /** Repositories to leave out, as `owner/name`. */
  excludeRepos?: string[];
  /** Maximum runs per repository + flow instructions. */
  maxPerFlow?: number;
  /** Share of repositories set aside for validation (0-1). */
  valRatio?: number;
  /** false: the site address and repository name stay as they are. */
  normalizeHosts?: boolean;
}

export const DEFAULT_MAX_PER_FLOW = 20;
export const DEFAULT_VAL_RATIO = 0.1;
export const PLACEHOLDER_HOST = "app.example";
export const PLACEHOLDER_REPO = "example/repo";

export interface DatasetExample {
  system: string;
  tools: Array<Record<string, unknown>>;
  messages: Anthropic.Messages.MessageParam[];
  target: { role: "assistant"; content: Array<Record<string, unknown>> };
  meta: {
    runId: string;
    turnIndex: number;
    stepIndex?: number;
    tool: string;
    schemaVersion: number;
    model: string;
    systemPromptVersion: string;
    toolSchemaVersion: string;
    outcome: "passed" | "failed";
    label?: RunLabel;
    device?: string;
    /** Hash of the repository (or site) id: for the split and dedup, doesn't reveal the name. */
    repo: string;
    capturedAt: string;
  };
}

/** Why a run wasn't taken. */
export type SkipReason =
  | "status_error"
  | "status_cancelled"
  | "failed_unlabeled"
  | "false_alarm"
  | "no_finish"
  | "missing_prompt"
  | "prompt_version"
  | "tool_version"
  | "model"
  | "excluded_repo"
  | "duplicate"
  | "over_flow_cap"
  | "privacy"
  | "no_targets";

export interface DatasetReport {
  runsIn: number;
  runsUsed: number;
  skipped: Partial<Record<SkipReason, number>>;
  /** Decisions not taken as targets, by reason. */
  turnsNotTargeted: Record<string, number>;
  train: number;
  val: number;
  trainRepos: number;
  valRepos: number;
  /** Example count by prompt version. */
  byPromptVersion: Record<string, number>;
  byModel: Record<string, number>;
}

export interface DatasetResult {
  train: DatasetExample[];
  val: DatasetExample[];
  report: DatasetReport;
}

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

/** The run's repository; the tested site for non-GitHub runs. */
function repoKeyOf(trace: RunTrainingTrace): string {
  if (trace.githubRepo) return `repo:${trace.githubRepo.toLowerCase()}`;
  try {
    return `site:${new URL(trace.baseUrl).host.toLowerCase()}`;
  } catch {
    return `site:${trace.baseUrl}`;
  }
}

const normalizeText = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();

/** The model's decision sequence (tool + input): to recognize runs following the same path. */
function decisionSignature(trace: RunTrainingTrace): string {
  return sha(
    JSON.stringify(
      trace.turns
        .filter((t) => t.kind !== "step_cache" && t.decision)
        .map((t) => [t.decision!.name, t.decision!.input]),
    ),
  );
}

/** Why it isn't a target; null if it is. */
export function notTargetReason(
  turn: TrainingTraceTurn,
  outcome: "passed" | "failed",
  missingImage: boolean,
): string | null {
  if (missingImage) return "image_not_stored";
  switch (turn.kind) {
    case "finish":
      return null;
    case "model_step": {
      if (!turn.toolResult?.isError) return null;
      const name = turn.decision?.name ?? "";
      if (!isCheckTool(name)) return "failed_action";
      // In a passing run a failed check is the model's wrong expectation; in a confirmed problem it's evidence
      return outcome === "failed" ? null : "failed_check_in_passed_run";
    }
    default:
      return turn.kind;
  }
}

/** Applies `fn` to every string in an object tree. */
function mapStrings<T>(value: T, fn: (s: string) => string): T {
  if (typeof value === "string") return fn(value) as T;
  if (Array.isArray(value)) return value.map((v) => mapStrings(v, fn)) as T;
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = mapStrings(v, fn);
  }
  return out as T;
}

/** Is there a string in the object tree that trips the masking rules? */
export function findPrivacyLeak(value: unknown): string | null {
  let leak: string | null = null;
  const pii = new PersonalDataScrubber();
  mapStrings(value, (s) => {
    if (!leak && (scrubSensitiveText(s) !== s || pii.scrub(s) !== s)) leak = s;
    return s;
  });
  return leak;
}

/** Replaces the tested site's address and repository name with placeholders. */
function hostNormalizer(trace: RunTrainingTrace): (s: string) => string {
  const replacements: Array<[string, string]> = [];
  try {
    const host = new URL(trace.baseUrl).host;
    // A very short name (e.g. "web") can appear in ordinary text too; not replaced
    if (host.length >= 4) replacements.push([host, PLACEHOLDER_HOST]);
  } catch {
    // invalid address: nothing to replace
  }
  if (trace.githubRepo) replacements.push([trace.githubRepo, PLACEHOLDER_REPO]);
  return (s) => replacements.reduce((acc, [from, to]) => acc.split(from).join(to), s);
}

/** The run's outcome from the label and result; the reason if it won't be taken. */
function runOutcome(
  trace: RunTrainingTrace,
  labels: RunLabels,
): { outcome: "passed" | "failed"; label?: RunLabel } | { skip: SkipReason } {
  const label = labels[trace.runId];
  if (label === "false_alarm") return { skip: "false_alarm" };
  const status = trace.outcome.status;
  if (status === "error") return { skip: "status_error" };
  if (status === "cancelled") return { skip: "status_cancelled" };
  if (status === "failed" && label !== "confirmed_bug") return { skip: "failed_unlabeled" };
  return { outcome: status, ...(label ? { label } : {}) };
}

/** A run's examples (reasons for non-target turns are counted). */
function examplesOf(
  trace: RunTrainingTrace,
  outcome: "passed" | "failed",
  label: RunLabel | undefined,
  repoHash: string,
  notTargeted: Record<string, number>,
): DatasetExample[] {
  const examples: DatasetExample[] = [];
  for (const rebuilt of rebuildConversation(trace)) {
    const reason = notTargetReason(rebuilt.turn, outcome, rebuilt.missingImage);
    if (reason) {
      notTargeted[reason] = (notTargeted[reason] ?? 0) + 1;
      continue;
    }
    const content = (rebuilt.turn.assistantContent ?? [])
      .map(normalizeAssistantBlock)
      .filter((b): b is Record<string, unknown> => b !== null);
    examples.push({
      system: trace.systemPrompt!,
      tools: trace.toolDefinitions!,
      messages: rebuilt.messages,
      target: { role: "assistant", content },
      meta: {
        runId: trace.runId,
        turnIndex: rebuilt.turn.turnIndex,
        ...(rebuilt.turn.stepIndex !== undefined ? { stepIndex: rebuilt.turn.stepIndex } : {}),
        tool: rebuilt.turn.decision?.name ?? "",
        schemaVersion: trace.schemaVersion,
        model: trace.model,
        systemPromptVersion: trace.systemPromptVersion,
        toolSchemaVersion: trace.toolSchemaVersion,
        outcome,
        ...(label ? { label } : {}),
        ...(trace.device ? { device: trace.device } : {}),
        repo: repoHash,
        capturedAt: trace.capturedAt,
      },
    });
  }
  return examples;
}

/** Produces the dataset from traces (pure function: doesn't read or write files). */
export function buildDataset(traces: RunTrainingTrace[], opts: DatasetOptions = {}): DatasetResult {
  const labels = opts.labels ?? {};
  const maxPerFlow = opts.maxPerFlow ?? DEFAULT_MAX_PER_FLOW;
  const valRatio = opts.valRatio ?? DEFAULT_VAL_RATIO;
  const normalizeHosts = opts.normalizeHosts ?? true;
  const excluded = new Set((opts.excludeRepos ?? []).map((r) => r.toLowerCase()));
  const inList = (list: string[] | undefined, v: string) => !list?.length || list.includes(v);

  const report: DatasetReport = {
    runsIn: traces.length,
    runsUsed: 0,
    skipped: {},
    turnsNotTargeted: {},
    train: 0,
    val: 0,
    trainRepos: 0,
    valRepos: 0,
    byPromptVersion: {},
    byModel: {},
  };
  const skip = (reason: SkipReason) => {
    report.skipped[reason] = (report.skipped[reason] ?? 0) + 1;
  };

  // 1. Run filters
  type Candidate = {
    trace: RunTrainingTrace;
    outcome: "passed" | "failed";
    label?: RunLabel;
    repoKey: string;
  };
  const candidates: Candidate[] = [];
  for (const trace of traces) {
    const verdict = runOutcome(trace, labels);
    if ("skip" in verdict) {
      skip(verdict.skip);
      continue;
    }
    if (trace.turns.at(-1)?.kind !== "finish") {
      skip("no_finish");
      continue;
    }
    if (!trace.systemPrompt || !trace.toolDefinitions?.length) {
      skip("missing_prompt");
      continue;
    }
    if (!inList(opts.promptVersions, trace.systemPromptVersion)) {
      skip("prompt_version");
      continue;
    }
    if (!inList(opts.toolVersions, trace.toolSchemaVersion)) {
      skip("tool_version");
      continue;
    }
    if (!inList(opts.models, trace.model)) {
      skip("model");
      continue;
    }
    // Sonnet / Opus runs can't be rebuilt exactly: thinking blocks aren't written to the trace and the
    // reminder messages added when they return without a tool call aren't trace turns. Unless asked for
    // explicitly with --model, only runs forced to call tools (Haiku) are taken.
    if (!opts.models?.length && !trace.model.startsWith("claude-haiku")) {
      skip("model");
      continue;
    }
    if (trace.githubRepo && excluded.has(trace.githubRepo.toLowerCase())) {
      skip("excluded_repo");
      continue;
    }
    candidates.push({ trace, ...verdict, repoKey: repoKeyOf(trace) });
  }

  // 2. Dedup: newest first (runId order for ones captured at the same time: deterministic)
  candidates.sort(
    (a, b) =>
      b.trace.capturedAt.localeCompare(a.trace.capturedAt) ||
      a.trace.runId.localeCompare(b.trace.runId),
  );
  const seenExact = new Set<string>();
  const perFlow = new Map<string, number>();
  const unique: Candidate[] = [];
  for (const c of candidates) {
    // The same task (repository, flow, first context: PR and project info included) and the same decision sequence
    const flowKey = `${c.repoKey}|${normalizeText(c.trace.flow.instructions)}`;
    const exact = sha(
      [flowKey, sha(c.trace.initialStaticContext), decisionSignature(c.trace)].join("|"),
    );
    if (seenExact.has(exact)) {
      skip("duplicate");
      continue;
    }
    seenExact.add(exact);
    const used = perFlow.get(flowKey) ?? 0;
    if (used >= maxPerFlow) {
      skip("over_flow_cap");
      continue;
    }
    perFlow.set(flowKey, used + 1);
    unique.push(c);
  }

  // 3. Examples, privacy and the split
  const train: DatasetExample[] = [];
  const val: DatasetExample[] = [];
  const trainRepos = new Set<string>();
  const valRepos = new Set<string>();
  for (const c of unique) {
    const repoHash = sha(c.repoKey).slice(0, 16);
    const notTargeted: Record<string, number> = {};
    let examples = examplesOf(c.trace, c.outcome, c.label, repoHash, notTargeted);
    if (examples.length === 0) {
      skip("no_targets");
      continue;
    }
    if (normalizeHosts) {
      const normalize = hostNormalizer(c.trace);
      examples = examples.map((e) => ({
        ...e,
        messages: mapStrings(e.messages, normalize),
        target: mapStrings(e.target, normalize),
      }));
    }
    // The system prompt and tool definitions are our text; only the part from the site is scanned
    if (examples.some((e) => findPrivacyLeak([e.messages, e.target]) !== null)) {
      skip("privacy");
      continue;
    }
    for (const [reason, n] of Object.entries(notTargeted)) {
      report.turnsNotTargeted[reason] = (report.turnsNotTargeted[reason] ?? 0) + n;
    }
    // The first 8 hex digits of the repository hash map to [0, 1): the same repository always lands on the same side
    const isVal = parseInt(sha(`split|${c.repoKey}`).slice(0, 8), 16) / 0x1_0000_0000 < valRatio;
    (isVal ? val : train).push(...examples);
    (isVal ? valRepos : trainRepos).add(repoHash);
    report.runsUsed += 1;
    for (const e of examples) {
      report.byPromptVersion[e.meta.systemPromptVersion] =
        (report.byPromptVersion[e.meta.systemPromptVersion] ?? 0) + 1;
      report.byModel[e.meta.model] = (report.byModel[e.meta.model] ?? 0) + 1;
    }
  }
  report.train = train.length;
  report.val = val.length;
  report.trainRepos = trainRepos.size;
  report.valRepos = valRepos.size;
  return { train, val, report };
}
