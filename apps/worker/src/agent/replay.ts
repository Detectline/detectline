/**
 * Replaying from the step cache: the action steps of the same flow's previous passing run are repeated
 * without asking the model (0 tokens); the model continues from where it left off. Used by agent/loop.ts.
 *
 * - The `finish` decision never comes from the cache; the last page view is always verified by the model.
 * - Replay stops at a sensitive `fill` step (defense in depth: it shouldn't be in Redis).
 * - Replayed steps are marked `step_cache` in the training trace: decisions the model didn't make
 *   don't mix into training data.
 * - If a step fails replay stops; the model looks at the page and continues from there.
 * - The page state is checked before each step: if in the recorded run the step was taken on another
 *   page or the target control (role + name) isn't on the page, the step isn't replayed and the model
 *   takes over. So there are no clicks on the wrong page and no timeouts spent waiting for the target.
 * - How replay ended (`stop`) goes to the result and training trace as a HIT / MISS report.
 */
import type {
  RunEvent,
  StepCacheReport,
  StepResult,
  TrainingTraceTurn,
  Usage,
} from "@detectline/shared";
import type { Frame, Page } from "playwright";
import { snapshot } from "../browser/session";
import {
  normalizeCachedStep,
  pagePathOf,
  type CachedStep,
  type StepCacheLookup,
} from "../cache/step-cache";
import type { SecretScrubber } from "../privacy/scrub";
import { isCheckTool, stripAnsi } from "./conversation";
import type { FinishGuard } from "./finish-guard";
import type { RecordedCall } from "./clean-session";
import {
  executeTool,
  getActiveTarget,
  isSensitiveField,
  sanitizeToolInput,
  type ToolContext,
} from "./tools";

/** Why replay stopped; "completed" if everything was replayed. */
export type ReplayStop =
  "completed" | "page_changed" | "target_missing" | "step_failed" | "sensitive_step" | "step_limit";

// Actions whose target is found by role + name: before replaying, the target is checked to be on the page
const TARGET_TOOLS = new Set(["click", "fill", "hover", "select_option"]);
// The page may load late: the target is waited for this long (much shorter than the tool's own timeout)
const TARGET_WAIT_MS = 3_000;

type AriaRole = Parameters<Page["getByRole"]>[0];

/** Is the recorded step's target on the page (role + name; select_option combobox). */
async function targetPresent(target: Page | Frame, step: CachedStep): Promise<boolean> {
  const name = String(step.input.name ?? "");
  const role = (step.tool === "select_option" ? "combobox" : step.input.role) as AriaRole;
  if (typeof role !== "string" || !name) return true;
  return target
    .getByRole(role, { name })
    .first()
    .waitFor({ state: "attached", timeout: TARGET_WAIT_MS })
    .then(
      () => true,
      () => false,
    );
}

export interface ReplayDeps {
  cachedSteps: CachedStep[];
  /** Step limit: replay repeats at most one step fewer (the model gets at least one turn). */
  maxSteps: number;
  deadline: number;
  baseUrl: string;
  toolCtx: ToolContext;
  scrubber: SecretScrubber;
  guard: FinishGuard;
  collectTrace: boolean;
  checkOverflow: boolean;
  // State shared with the loop (updated in place)
  steps: StepResult[];
  bufferedTurns: Array<Omit<TrainingTraceTurn, "turnIndex">>;
  observedProviders: Set<string>;
  successfulActions: CachedStep[];
  /** A replayed step (for reproduction; reproduce.ts). */
  recordCall?: (call: RecordedCall) => void;
  onEvent?: (event: RunEvent) => Promise<void> | void;
  captureErrorScreenshot: (stepIndex: number) => Promise<string | undefined>;
}

export type ReplayResult =
  | { timedOut: true }
  | {
      timedOut: false;
      summaryLines: string[];
      brokenNote: string;
      /** A sensitive step was replayed: steps after it aren't cached. */
      cachingBlocked: boolean;
      /** How replay ended. */
      stop: ReplayStop;
      /** Number of steps replayed successfully. */
      replayed: number;
    };

export async function replayCachedSteps(d: ReplayDeps): Promise<ReplayResult> {
  const { toolCtx, scrubber } = d;
  const summaryLines: string[] = [];
  let brokenNote = "";
  let cachingBlocked = false;
  let stop: ReplayStop = "completed";
  let replayed = 0;

  const maxReplaySteps = Math.max(0, d.maxSteps - 1);
  const playable = d.cachedSteps.filter((c) => c.tool !== "finish");
  if (playable.length > maxReplaySteps) stop = "step_limit";
  for (const cached of playable.slice(0, maxReplaySteps)) {
    // Defense in depth: never replay from the cache if Redis has a sensitive fill step
    if (cached.tool === "fill" && isSensitiveField(String(cached.input.name ?? ""))) {
      stop = "sensitive_step";
      break;
    }
    if (Date.now() > d.deadline) return { timedOut: true };

    const stepIndex = d.steps.length;
    // Page state: we must be on the page where the step was taken in the recorded run and the target
    // must be on the page; otherwise the step isn't replayed (not counted) and the model takes over here
    const here = pagePathOf(toolCtx.page.url());
    if (cached.path !== undefined && cached.path !== here) {
      stop = "page_changed";
      brokenNote = scrubber.scrub(
        `Cached step ${stepIndex} (${cached.tool}) was not replayed: the recorded run took it on ${cached.path}, but the current page is ${here}. Look at the current page and continue the flow from there.`,
      );
      break;
    }
    if (TARGET_TOOLS.has(cached.tool) && !(await targetPresent(getActiveTarget(toolCtx), cached))) {
      stop = "target_missing";
      brokenNote = scrubber.scrub(
        `Cached step ${stepIndex} (${cached.tool}) was not replayed: its target (${String(cached.input.role ?? "combobox")} "${String(cached.input.name ?? "")}") is not on the page now. Look at the current page and continue the flow from there.`,
      );
      break;
    }
    let safeInput = sanitizeToolInput(cached.tool, cached.input);
    const stepStartedAt = new Date();
    const stepStartMs = Date.now();
    const replaySnapshot = d.collectTrace
      ? scrubber.scrub(
          await snapshot(toolCtx.page, toolCtx.activeFrame, {
            checkOverflow: d.checkOverflow,
          }).catch(() => ""),
        )
      : "";

    await d.onEvent?.({ type: "step_started", index: stepIndex, action: cached.tool });

    try {
      const outcome = await executeTool(toolCtx, cached.tool, cached.input);
      if (outcome.sanitizedInput) {
        safeInput = outcome.sanitizedInput;
      }
      if (outcome.observedProvider) d.observedProviders.add(outcome.observedProvider);
      if (outcome.secretsToScrub) {
        for (const s of outcome.secretsToScrub) scrubber.registerSecret(s.value, s.tag);
      }
      if (outcome.sensitive) scrubber.hadSensitiveInputs = true;

      const scrubbedOutcomeText = scrubber.scrub(outcome.text);
      const scrubbedSafeInput = scrubber.scrubValue(safeInput);
      const detail = `${scrubbedOutcomeText} (from cache)`;
      const stepDurationMs = Date.now() - stepStartMs;
      const step: StepResult = {
        index: stepIndex,
        action: cached.tool,
        input: scrubbedSafeInput,
        detail,
        ok: true,
        startedAt: stepStartedAt.toISOString(),
        durationMs: stepDurationMs,
      };
      d.steps.push(step);
      d.recordCall?.({
        step: stepIndex,
        tool: cached.tool,
        input: cached.input,
        ok: true,
        ...(outcome.sensitive ? { sensitive: true } : {}),
      });
      if (d.collectTrace) {
        d.bufferedTurns.push({
          stepIndex,
          kind: "step_cache",
          startedAt: stepStartedAt.toISOString(),
          durationMs: stepDurationMs,
          pageSnapshot: replaySnapshot,
          decision: { name: cached.tool, input: scrubbedSafeInput },
          toolResult: { text: scrubbedOutcomeText, isError: false },
        });
      }
      replayed++;
      if (outcome.sensitive) {
        cachingBlocked = true;
      } else {
        const cacheEntry = normalizeCachedStep(
          cached.tool,
          cached.input,
          d.baseUrl,
          undefined,
          here,
        );
        if (cacheEntry) d.successfulActions.push(cacheEntry);
      }
      summaryLines.push(`- Step ${stepIndex} (${cached.tool}): ${scrubbedOutcomeText}`);
      await d.onEvent?.({ type: "step_finished", step });
      if (outcome.sensitive) {
        stop = "sensitive_step";
        break;
      }
    } catch (err) {
      const rawErrMsg = stripAnsi(err instanceof Error ? err.message : String(err));
      const errMsg = scrubber.scrub(rawErrMsg);
      const detail = `Cached step failed (${errMsg}); continuing step by step`;
      const stepDurationMs = Date.now() - stepStartMs;
      const screenshotKey = await d.captureErrorScreenshot(stepIndex);
      const scrubbedSafeInput = scrubber.scrubValue(safeInput);
      const step: StepResult = {
        index: stepIndex,
        action: cached.tool,
        input: scrubbedSafeInput,
        detail,
        ok: false,
        startedAt: stepStartedAt.toISOString(),
        durationMs: stepDurationMs,
        ...(screenshotKey ? { screenshotKey } : {}),
      };
      d.steps.push(step);
      d.recordCall?.({ step: stepIndex, tool: cached.tool, input: cached.input, ok: false });
      if (d.collectTrace) {
        d.bufferedTurns.push({
          stepIndex,
          kind: "step_cache",
          startedAt: stepStartedAt.toISOString(),
          durationMs: stepDurationMs,
          pageSnapshot: replaySnapshot,
          decision: { name: cached.tool, input: scrubbedSafeInput },
          toolResult: { text: errMsg, isError: true },
        });
      }
      if (isCheckTool(cached.tool)) {
        d.guard.recordCachedCheckFailure(stepIndex, errMsg, cached.tool, cached.input);
      }
      stop = "step_failed";
      brokenNote = `Cached step ${stepIndex} (${cached.tool}) failed: ${errMsg}. Look at the current page and continue the flow from there.`;
      await d.onEvent?.({ type: "step_finished", step });
      break;
    }
  }
  return { timedOut: false, summaryLines, brokenNote, cachingBlocked, stop, replayed };
}

/**
 * The run's cache report (result and trace): HIT / PARTIAL / MISS, reason and estimated tokens saved
 * (replayed steps × average tokens per model call in this run). Absent when the cache is off.
 */
export function buildStepCacheReport(
  lookup: StepCacheLookup | null,
  replay: { stop: ReplayStop; replayed: number } | null,
  usage: Pick<
    Usage,
    "modelCalls" | "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens"
  >,
): StepCacheReport | undefined {
  if (!lookup) return undefined;
  const cachedSteps = lookup.steps?.filter((s) => s.tool !== "finish").length ?? 0;
  const passes = lookup.passes !== undefined ? { passes: lookup.passes } : {};
  if (!lookup.steps || !replay) {
    return {
      status: "miss",
      reason: lookup.miss ?? "no_entry",
      ...passes,
      cachedSteps,
      replayedSteps: 0,
    };
  }
  const { stop, replayed } = replay;
  const status = replayed === 0 ? "miss" : stop === "completed" ? "hit" : "partial";
  const perCall =
    usage.modelCalls > 0
      ? (usage.inputTokens + usage.outputTokens + usage.cacheReadTokens + usage.cacheWriteTokens) /
        usage.modelCalls
      : 0;
  return {
    status,
    ...(stop !== "completed" ? { reason: stop } : {}),
    ...passes,
    cachedSteps,
    replayedSteps: replayed,
    ...(replayed > 0 && perCall > 0
      ? { estimatedSavedTokens: Math.round(replayed * perCall) }
      : {}),
  };
}

/** The note added to the first message: which steps were replayed from the cache (English, goes to the model). */
export function replayContextNote(summaryLines: string[], brokenNote: string): string {
  return summaryLines.length > 0 || brokenNote
    ? `\n\nSteps already replayed from cache:\n${
        summaryLines.length > 0 ? summaryLines.join("\n") : "(none)"
      }\n${
        brokenNote
          ? brokenNote
          : "All cached steps were replayed. Check the current page against the instructions: call finish if the flow is complete or something is wrong, otherwise continue."
      }`
    : "";
}
