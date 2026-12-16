/**
 * End of run: collecting what was learned (project context), the final masking of steps and the summary,
 * producing and handing over the training trace. Used by agent/loop.ts.
 *
 * Trace collection and handover fail open: an error never affects the run's result.
 */
import type {
  AccessibilityFinding,
  WcagAudit,
  BrokenDataFinding,
  DiscoveredProjectContext,
  DoubleSubmitProbe,
  RunIncomplete,
  SessionDrop,
  StepCacheReport,
  RunBaseline,
  RunEvidence,
  RunReproduction,
  RunTrainingTrace,
  StepResult,
  VisualFinding,
  ControlFinding,
} from "@detectline/shared";
import { env } from "../env";
import { PersonalDataScrubber } from "../privacy/personal";
import type { SecretScrubber } from "../privacy/scrub";
import { writeTrainingTraceFile, type TrainingTraceCollector } from "../training/trace";
import type { PageLog } from "./grounding";
import type { PageMap } from "./page-map";
import type { UsageMeter } from "./usage";

/** End-of-run callbacks (the relevant part of RunFlowOptions). */
export interface ArtifactCallbacks {
  /** Exports the (masked) fine-tuning training trace collected in the run and returns its key. */
  onTrainingTrace?: (
    trace: RunTrainingTrace,
  ) => Promise<string | undefined> | string | undefined | void;
  /** Reports the (masked) project context discovered during the run. */
  onDiscoveredContext?: (context: DiscoveredProjectContext) => Promise<void> | void;
}

/** Masks the list, shortens it and drops duplicates. */
function dedupeScrubbedList(items: string[], scrubber: SecretScrubber, maxLen: number): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of items) {
    const cleaned = scrubber.scrub(raw).trim().slice(0, maxLen);
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
  }
  return out;
}

/**
 * Collects what was learned in the run (discovered_facts, suggested_flows from finish and payment providers
 * seen) into a single object for the api. undefined if there's none.
 * The api adds it to the repository's project notes (api/src/runs/project-notes.ts).
 */
export function buildDiscoveredContext(
  observedProviders: Set<string>,
  finishFacts: { fact: string; evidence: string; kind?: "rule" | "fact" }[],
  suggestedFlows: string[],
  summary: string,
  scrubber: SecretScrubber,
  pageLog: PageLog,
  pageMap: PageMap,
): DiscoveredProjectContext | undefined {
  // App map: page structure (no content); personal data like emails/phone numbers is masked too
  const personal = new PersonalDataScrubber();
  const pages = pageMap.list((t) => personal.scrub(scrubber.scrub(t)).trim().slice(0, 200));
  // Every fact is verified with a quote from the page; unverifiable ones are dropped (grounding.ts)
  const { grounded: rawGrounded, dropped } = pageLog.ground(finishFacts);
  const seenTexts = new Set<string>();
  const groundedFacts = rawGrounded
    .map((g) => ({
      kind: g.kind,
      text: scrubber.scrub(g.text).trim().slice(0, 500),
      quote: scrubber.scrub(g.quote).trim().slice(0, 300),
      url: scrubber.scrub(g.url).slice(0, 200),
      step: g.step,
    }))
    .filter((g) => {
      const key = g.text.toLowerCase();
      if (!g.text || !g.quote || seenTexts.has(key)) return false;
      seenTexts.add(key);
      return true;
    })
    .slice(0, 30);
  const facts = groundedFacts.map((g) => g.text);
  const flows = dedupeScrubbedList(suggestedFlows, scrubber, 200).slice(0, 20);
  const paymentProviders = dedupeScrubbedList(Array.from(observedProviders), scrubber, 60).slice(
    0,
    10,
  );
  if (
    facts.length === 0 &&
    flows.length === 0 &&
    paymentProviders.length === 0 &&
    !dropped &&
    pages.length === 0
  ) {
    return undefined;
  }
  const scrubbedSummary = scrubber.scrub(summary).trim().slice(0, 2000);
  return {
    facts,
    groundedFacts,
    ...(dropped ? { droppedFacts: dropped } : {}),
    ...(pages.length ? { pages } : {}),
    ...(flows.length > 0 ? { suggestedFlows: flows } : {}),
    ...(paymentProviders.length > 0 ? { paymentProviders } : {}),
    ...(scrubbedSummary ? { summary: scrubbedSummary } : {}),
  };
}

/**
 * Called once as the run ends: masks steps and the summary one last time, produces the training trace
 * and gives it to onTrainingTrace, reports what was learned to onDiscoveredContext.
 */
export async function finalizeRunArtifacts(params: {
  traceCollector: TrainingTraceCollector | null;
  scrubber: SecretScrubber;
  status: "passed" | "failed" | "error" | "cancelled";
  summary: string;
  steps: StepResult[];
  usage: ReturnType<UsageMeter["snapshot"]>;
  durationMs: number;
  discoveredContext?: DiscoveredProjectContext;
  visualFindings?: VisualFinding[];
  accessibilityFindings?: AccessibilityFinding[];
  wcagAudit?: WcagAudit;
  controlFindings?: ControlFinding[];
  brokenData?: BrokenDataFinding[];
  reproduction?: RunReproduction;
  baseline?: RunBaseline;
  evidence?: RunEvidence;
  doubleSubmit?: DoubleSubmitProbe;
  incomplete?: RunIncomplete;
  sessionDrops?: SessionDrop[];
  stepCache?: StepCacheReport;
  options?: ArtifactCallbacks;
}): Promise<{
  summary: string;
  discoveredContext?: DiscoveredProjectContext;
  trainingTraceKey?: string;
  /** Masked unlabeled control findings (go to the api with the result). */
  accessibilityFindings?: AccessibilityFinding[];
}> {
  const { traceCollector, scrubber, status, steps, usage, durationMs, options } = params;
  scrubber.scrubSteps(steps);
  const scrubbedSummary = scrubber.scrub(params.summary);
  const scrubbedDiscovered = params.discoveredContext
    ? scrubber.scrubValue(params.discoveredContext)
    : undefined;

  let trainingTraceKey: string | undefined;
  if (traceCollector) {
    const trace = traceCollector.finalize(scrubber, {
      status,
      summary: scrubbedSummary,
      durationMs,
      steps,
      usage,
      discoveredContext: scrubbedDiscovered,
      visualFindings: params.visualFindings,
      accessibilityFindings: params.accessibilityFindings,
      ...(params.wcagAudit ? { wcagAudit: params.wcagAudit } : {}),
      controlFindings: params.controlFindings,
      brokenData: params.brokenData,
      ...(params.reproduction ? { reproduction: params.reproduction } : {}),
      ...(params.baseline ? { baseline: params.baseline } : {}),
      ...(params.evidence ? { evidence: params.evidence } : {}),
      ...(params.doubleSubmit ? { doubleSubmit: params.doubleSubmit } : {}),
      ...(params.incomplete ? { incomplete: params.incomplete } : {}),
      ...(params.sessionDrops?.length ? { sessionDrops: params.sessionDrops } : {}),
      ...(params.stepCache ? { stepCache: params.stepCache } : {}),
    });
    if (env.trainingTracesDir) {
      try {
        trainingTraceKey = await writeTrainingTraceFile(env.trainingTracesDir, trace);
      } catch (err) {
        console.warn(`[worker] couldn't write the training trace to a local file:`, err);
      }
    }
    if (options?.onTrainingTrace) {
      try {
        const uploadedKey = await options.onTrainingTrace(trace);
        if (uploadedKey) trainingTraceKey = uploadedKey;
      } catch (err) {
        console.warn(`[worker] onTrainingTrace callback failed:`, err);
      }
    }
  }

  if (scrubbedDiscovered && options?.onDiscoveredContext) {
    try {
      await options.onDiscoveredContext(scrubbedDiscovered);
    } catch (err) {
      console.warn(`[worker] onDiscoveredContext callback failed:`, err);
    }
  }

  const accessibilityFindings = params.accessibilityFindings?.length
    ? params.accessibilityFindings.map((f) => scrubber.scrubValue(f))
    : undefined;
  return {
    summary: scrubbedSummary,
    ...(scrubbedDiscovered ? { discoveredContext: scrubbedDiscovered } : {}),
    ...(trainingTraceKey ? { trainingTraceKey } : {}),
    ...(accessibilityFindings ? { accessibilityFindings } : {}),
  };
}
