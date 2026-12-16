/**
 * Collecting and exporting the run trace (trajectory) for the fine-tuning dataset.
 *
 * For every model turn it produces, scrubbed of PII/secrets, the untrimmed Page ARIA view the agent
 * actually saw, version hashes (sha256) of the system prompt and tool schema, the model's tool
 * decision (`tool_use`), the result returned and usage metrics, as a `RunTrainingTrace` (JSONL).
 */
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  RunTrainingTrace,
  type AccessibilityFinding,
  type WcagAudit,
  type BrokenDataFinding,
  type ChangedFile,
  type DiscoveredProjectContext,
  type BrowserEvent,
  type DoubleSubmitProbe,
  type DuplicateRequest,
  type PageProblem,
  type RateLimitSighting,
  type SessionDrop,
  type StepCacheReport,
  type RunDevice,
  type Flow,
  type RunCrash,
  type RunIncomplete,
  type StepResult,
  type TrainingTraceTurn,
  type RunBaseline,
  type RunEvidence,
  type RunReproduction,
  type Usage,
  type VisualFinding,
  type ControlFinding,
} from "@detectline/shared";
import { PersonalDataScrubber } from "../privacy/personal";
import type { ScrubberEvent, SecretScrubber } from "../privacy/scrub";

/** A deterministic version hash of the system prompt text. */
export function computePromptVersion(systemPrompt: string): string {
  const hash = createHash("sha256").update(systemPrompt).digest("hex").slice(0, 16);
  return `sha256:${hash}`;
}

/** A deterministic version hash of the tool schema definitions. */
export function computeToolSchemaVersion(tools: unknown): string {
  const hash = createHash("sha256").update(JSON.stringify(tools)).digest("hex").slice(0, 16);
  return `sha256:${hash}`;
}

export interface TrainingTraceInit {
  runId: string;
  model: string;
  systemPromptVersion: string;
  toolSchemaVersion: string;
  /** The full system prompt text; our own fixed text, so it isn't masked. */
  systemPrompt?: string;
  /** Tool definitions given to the model; a fixed schema, so it isn't masked. */
  toolDefinitions?: unknown[];
  baseUrl: string;
  flow: Flow;
  initialStaticContext: string;
  projectContextIncluded: boolean;
  githubRepo?: string;
  /** The device the run used (desktop / mobile model). */
  device?: RunDevice;
  /** Whether page diff mode was on in this run. */
  pageDiffMode?: boolean;
  /** The browser's language and time zone, if different from the default. */
  locale?: string;
  timezoneId?: string;
  /** Changed files shown to the model (same as the list in the prompt). */
  changedFiles?: ChangedFile[];
  changedFilesTotal?: number;
  /** Page problems on the first page load (before the first model turn). */
  initialPageProblems?: PageProblem[];
  /** Browser events on the first page load (before the first model turn). */
  initialBrowserEvents?: BrowserEvent[];
  /** Requests sent several times at once on the first page load. */
  initialDuplicateRequests?: DuplicateRequest[];
  /** A CAPTCHA visible on the opening page and the note sent to the model. */
  initialCaptcha?: { kind: string; blocking: boolean };
  initialCaptchaNote?: string;
  /** If the opening page is an email wall (browser/email-wall.ts), and the note sent to the model. */
  initialEmailWall?: boolean;
  initialEmailWallNote?: string;
  /** If the opening page is an SMS / 2FA code wall (browser/sms-wall.ts), and the note sent to the model. */
  initialSmsWall?: boolean;
  initialSmsWallNote?: string;
  /** 429s the site returned at opening, the time waited and the note sent to the model (browser/rate-limit.ts). */
  initialRateLimit?: RateLimitSighting;
  initialRateLimitNote?: string;
}

export interface TrainingTraceOutcomeInput {
  status: "passed" | "failed" | "error" | "cancelled";
  summary: string;
  durationMs?: number;
  steps: StepResult[];
  usage?: Usage;
  discoveredContext?: DiscoveredProjectContext;
  /** Visual problems measured in the browser during the run. */
  visualFindings?: VisualFinding[];
  /** Accessibility findings on tested pages. */
  accessibilityFindings?: AccessibilityFinding[];
  /** WCAG audit (axe-core); selectors are masked. */
  wcagAudit?: WcagAudit;
  /** Unusable controls measured on failed clicks/hovers (the model doesn't see them). */
  controlFindings?: ControlFinding[];
  /** Broken data seen on pages (the model doesn't see it); its texts are masked and shortened here. */
  brokenData?: BrokenDataFinding[];
  /** Reproduction result of a failed run (only numbers and fixed labels; no text). */
  reproduction?: RunReproduction;
  /** Whether the problem exists in the base environment too (only numbers and fixed labels; no text). */
  baseline?: RunBaseline;
  /** Evidence kinds a failed run rests on (only fixed labels; no text). */
  evidence?: RunEvidence;
  /** Result of the double-click check (the button name and path come from the site: masked). */
  doubleSubmit?: DoubleSubmitProbe;
  /** The run process crashed (the trace was completed from the copy in the main process). */
  crash?: RunCrash;
  /** The run is unfinished (CAPTCHA, email confirmation); the path comes from the site: masked. */
  incomplete?: RunIncomplete;
  /** Sessions dropped mid-run; the path and account name are masked (browser/session-drop.ts). */
  sessionDrops?: SessionDrop[];
  /** Result of the step cache (only numbers and fixed labels). */
  stepCache?: StepCacheReport;
}

/**
 * Events going to the trace's copy in the main process (training/trace-copy.ts): if the run process
 * crashes the trace is completed from there. Raw (unmasked) data; kept in memory only.
 * - broken: an event couldn't be sent, the copy is incomplete (not used)
 */
export type TraceMirrorEvent =
  | { kind: "meta"; meta: TrainingTraceInit }
  | { kind: "turn"; turn: Omit<TrainingTraceTurn, "turnIndex"> }
  | { kind: "broken" }
  | ScrubberEvent;

export type TraceMirror = (event: TraceMirrorEvent) => void;

const shortenFinding = (f: BrokenDataFinding): BrokenDataFinding => ({
  ...f,
  text: f.text.length > 80 ? `${f.text.slice(0, 79)}…` : f.text,
  path: f.path.slice(0, 500),
});

/**
 * Collects model turns and steps replayed from the cache in order during a single run; when the run
 * ends it runs a second secret scan over the whole history and produces a consistent `RunTrainingTrace`.
 */
export class TrainingTraceCollector {
  private readonly turns: TrainingTraceTurn[] = [];
  private readonly meta: TrainingTraceInit;

  /** `mirror`: the start info and every turn also go to the copy in the main process. */
  constructor(
    meta: TrainingTraceInit,
    private readonly mirror?: TraceMirror,
  ) {
    this.meta = meta;
    mirror?.({ kind: "meta", meta });
  }

  recordTurn(turn: Omit<TrainingTraceTurn, "turnIndex">): void {
    this.mirror?.({ kind: "turn", turn });
    this.turns.push({
      ...turn,
      turnIndex: this.turns.length,
    });
  }

  /**
   * Final secret cleanup over all steps and turns at the end of the run.
   * E.g. an OTP or card data obtained at step 5 that appeared on an earlier page or step is scrubbed
   * from those turns retroactively.
   */
  finalize(scrubber: SecretScrubber, outcome: TrainingTraceOutcomeInput): RunTrainingTrace {
    scrubber.scrubSteps(outcome.steps);

    // No personal data in training data either: email, phone, name, address (privacy/personal)
    const pii = new PersonalDataScrubber();
    pii.registerSteps(outcome.steps);
    const clean = (t: string) => pii.scrub(scrubber.scrub(t));

    const scrubbedStaticContext = clean(this.meta.initialStaticContext);
    const scrubbedBaseUrl = clean(this.meta.baseUrl);
    const scrubbedFlow: Flow = {
      name: clean(this.meta.flow.name),
      instructions: clean(this.meta.flow.instructions),
    };
    const scrubbedTurns = this.turns.map((turn) => pii.scrubValue(scrubber.scrubValue(turn)));
    const scrubbedSummary = clean(outcome.summary);
    const scrubbedDiscovered = outcome.discoveredContext
      ? pii.scrubValue(scrubber.scrubValue(outcome.discoveredContext))
      : undefined;

    return RunTrainingTrace.parse({
      schemaVersion: 1,
      runId: this.meta.runId,
      capturedAt: new Date().toISOString(),
      model: this.meta.model,
      systemPromptVersion: this.meta.systemPromptVersion,
      toolSchemaVersion: this.meta.toolSchemaVersion,
      ...(this.meta.systemPrompt !== undefined ? { systemPrompt: this.meta.systemPrompt } : {}),
      ...(this.meta.toolDefinitions !== undefined
        ? { toolDefinitions: this.meta.toolDefinitions }
        : {}),
      baseUrl: scrubbedBaseUrl,
      flow: scrubbedFlow,
      initialStaticContext: scrubbedStaticContext,
      projectContextIncluded: this.meta.projectContextIncluded,
      ...(this.meta.githubRepo ? { githubRepo: this.meta.githubRepo } : {}),
      ...(this.meta.device ? { device: this.meta.device } : {}),
      ...(this.meta.pageDiffMode !== undefined ? { pageDiffMode: this.meta.pageDiffMode } : {}),
      ...(this.meta.locale ? { locale: this.meta.locale } : {}),
      ...(this.meta.timezoneId ? { timezoneId: this.meta.timezoneId } : {}),
      ...(this.meta.changedFiles
        ? { changedFiles: pii.scrubValue(scrubber.scrubValue(this.meta.changedFiles)) }
        : {}),
      ...(this.meta.changedFilesTotal !== undefined
        ? { changedFilesTotal: this.meta.changedFilesTotal }
        : {}),
      ...(this.meta.initialPageProblems?.length
        ? {
            initialPageProblems: pii.scrubValue(scrubber.scrubValue(this.meta.initialPageProblems)),
          }
        : {}),
      ...(this.meta.initialBrowserEvents?.length
        ? {
            initialBrowserEvents: pii.scrubValue(
              scrubber.scrubValue(this.meta.initialBrowserEvents),
            ),
          }
        : {}),
      ...(this.meta.initialDuplicateRequests?.length
        ? {
            initialDuplicateRequests: pii.scrubValue(
              scrubber.scrubValue(this.meta.initialDuplicateRequests),
            ),
          }
        : {}),
      ...(this.meta.initialCaptcha ? { initialCaptcha: this.meta.initialCaptcha } : {}),
      ...(this.meta.initialCaptchaNote ? { initialCaptchaNote: this.meta.initialCaptchaNote } : {}),
      ...(this.meta.initialEmailWall ? { initialEmailWall: true } : {}),
      ...(this.meta.initialEmailWallNote
        ? { initialEmailWallNote: this.meta.initialEmailWallNote }
        : {}),
      ...(this.meta.initialSmsWall ? { initialSmsWall: true } : {}),
      ...(this.meta.initialSmsWallNote ? { initialSmsWallNote: this.meta.initialSmsWallNote } : {}),
      // Paths come from the site: masked
      ...(this.meta.initialRateLimit
        ? { initialRateLimit: pii.scrubValue(scrubber.scrubValue(this.meta.initialRateLimit)) }
        : {}),
      ...(this.meta.initialRateLimitNote
        ? { initialRateLimitNote: clean(this.meta.initialRateLimitNote) }
        : {}),
      ...(outcome.visualFindings?.length
        ? { visualFindings: pii.scrubValue(scrubber.scrubValue(outcome.visualFindings)) }
        : {}),
      ...(outcome.controlFindings?.length
        ? { controlFindings: pii.scrubValue(scrubber.scrubValue(outcome.controlFindings)) }
        : {}),
      ...(outcome.accessibilityFindings?.length
        ? {
            accessibilityFindings: pii.scrubValue(
              scrubber.scrubValue(outcome.accessibilityFindings),
            ),
          }
        : {}),
      ...(outcome.wcagAudit
        ? { wcagAudit: pii.scrubValue(scrubber.scrubValue(outcome.wcagAudit)) }
        : {}),
      ...(outcome.brokenData
        ? {
            // Masked first, then shortened: a cut-off email or number wouldn't be recognized
            brokenData: pii.scrubValue(scrubber.scrubValue(outcome.brokenData)).map(shortenFinding),
          }
        : {}),
      turns: scrubbedTurns,
      outcome: {
        status: outcome.status,
        summary: scrubbedSummary,
        ...(outcome.durationMs !== undefined ? { durationMs: outcome.durationMs } : {}),
        stepCount: outcome.steps.length,
        hadSensitiveInputs: scrubber.hadSensitiveInputs,
        redactionCount: scrubber.redactionCount + pii.count,
        ...(outcome.crash ? { crash: outcome.crash } : {}),
        ...(outcome.incomplete
          ? { incomplete: pii.scrubValue(scrubber.scrubValue(outcome.incomplete)) }
          : {}),
        ...(outcome.sessionDrops?.length
          ? { sessionDrops: pii.scrubValue(scrubber.scrubValue(outcome.sessionDrops)) }
          : {}),
        ...(outcome.stepCache ? { stepCache: outcome.stepCache } : {}),
      },
      ...(outcome.usage ? { usage: outcome.usage } : {}),
      ...(scrubbedDiscovered ? { discoveredContext: scrubbedDiscovered } : {}),
      ...(outcome.reproduction ? { reproduction: outcome.reproduction } : {}),
      ...(outcome.baseline ? { baseline: outcome.baseline } : {}),
      ...(outcome.evidence ? { evidence: outcome.evidence } : {}),
      ...(outcome.doubleSubmit
        ? { doubleSubmit: pii.scrubValue(scrubber.scrubValue(outcome.doubleSubmit)) }
        : {}),
    });
  }
}

/** Serializes the validated training trace as single-line JSONL (ending in `\n`). */
export function serializeTrainingTraceJsonl(trace: RunTrainingTrace): string {
  const validated = RunTrainingTrace.parse(trace);
  return `${JSON.stringify(validated)}\n`;
}

/** Writes the training trace to a local directory as `<runId>.jsonl` and returns its path. */
export async function writeTrainingTraceFile(
  dir: string,
  trace: RunTrainingTrace,
): Promise<string> {
  const resolvedDir = path.resolve(dir);
  await mkdir(resolvedDir, { recursive: true });
  const filePath = path.join(resolvedDir, `${trace.runId}.jsonl`);
  await writeFile(filePath, serializeTrainingTraceJsonl(trace), "utf8");
  return filePath;
}
