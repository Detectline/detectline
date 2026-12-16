/**
 * The agent loop: LOOK -> DECIDE -> ACT
 *
 * 1. Look:    Playwright takes the page's accessibility tree.
 * 2. Decide:  Claude picks the next step as a tool call.
 * 3. Act:     executeTool performs that step in the browser.
 * Repeats until the model says "finish", the step limit (AGENT_MAX_STEPS) or the time limit
 * (RUN_TIMEOUT_MS). The limits keep a looping model from spending tokens forever.
 */
import { pathOf } from "./grounding";
import {
  accessSecrets,
  buildAccountsBlock,
  maskAccountPasswords,
  NO_ACCESS,
  previewSessionOptions,
  type RunAccess,
} from "../access";
import { rm } from "node:fs/promises";
import type Anthropic from "@anthropic-ai/sdk";
import type { Page } from "playwright";
import type {
  BrowserEvent,
  DiscoveredProjectContext,
  DoubleSubmitProbe,
  DuplicateRequest,
  PageProblem,
  RunEvent,
  RunIncomplete,
  RunJob,
  ControlFinding,
  PageSnapshot,
  RunBaseline,
  RunReproduction,
  RunResult,
  RunTrainingTrace,
  StepResult,
  TrainingTraceTurn,
} from "@detectline/shared";
import { assertPublicUrl } from "@detectline/shared/net";
import { env } from "../env";
import { captureMaskedScreenshot, openSession } from "../browser/session";
import { pageFingerprint } from "../browser/page-fingerprint";

/** At most this many page screenshots for visual comparison. */
const MAX_PAGE_SNAPSHOTS = 6;
import { watchDuplicateRequests } from "../browser/duplicate-requests";
import { watchPageProblems } from "../browser/page-problems";
import { rateLimitStopSummary, watchRateLimit } from "../browser/rate-limit";
import { SessionWatcher, sessionDropSummary } from "../browser/session-drop";
import { TotpEntrant, totpSecretValues } from "../browser/totp";
import { watchPerformance } from "../browser/performance";
import { watchLiveMessages } from "../browser/live-messages";
import { WcagAuditor } from "../browser/wcag-audit";
import { openFirstPage } from "../browser/preview-ready";
import { BrowserTabs } from "../browser/tabs";
import {
  CONTROL_ACTIONS,
  diagnoseControl,
  type ControlProblem,
} from "../browser/control-visibility";
import { BrokenDataFindings } from "./broken-data-findings";
import { isCheckTool, markMovingCacheBreakpoint, pushObservation, stripAnsi } from "./conversation";
import { deviceContextBlock, deviceProfile } from "../browser/devices";
import { browserLocale, localeContextBlock, siteLanguageOf } from "../browser/locale";
import {
  buildFlowCacheKey,
  normalizeCachedStep,
  pagePathOf,
  type CachedStep,
  type StepCache,
  type StepCacheLookup,
} from "../cache/step-cache";
import {
  detectProviders,
  liveEnvironmentNote,
  loadPacks,
  type PageSignals,
  providerEnvironment,
  providerNotes,
  selectRelevantPacks,
} from "../packs";
import { SecretScrubber } from "../privacy/scrub";
import { TrainingTraceCollector, type TraceMirror } from "../training/trace";
import { decide } from "./model";
import { ModelCapacityError, WaitBudget } from "./model-gate";
import { isPageCrash, PAGE_CRASHED_SUMMARY } from "./page-crash";
import { choosePageDiffMode } from "./page-diff";
import { allowedDestructive, blockedActionMessage, blockTraceFields } from "../browser/destructive";
import {
  blockedDestructiveAction,
  resolveRefInput,
  executeTool,
  withoutWorkerFields,
  getActiveTarget,
  sanitizeToolInput,
  toolDefinitions,
  type ToolContext,
  type ToolOutcome,
} from "./tools";
import { UsageMeter } from "./usage";
import { FinishChallenge, FinishGuard } from "./finish-guard";
import { RepeatedActions } from "./repeat-actions";
import { Observer, type Observation } from "./observation";
import { captchaStopSummary, type CaptchaKind } from "../browser/captcha";
import { emailWallStopSummary } from "../browser/email-wall";
import { smsWallStopSummary } from "../browser/sms-wall";
import {
  buildStepCacheReport,
  replayCachedSteps,
  replayContextNote,
  type ReplayStop,
} from "./replay";
import type { RecordedCall } from "./clean-session";
import { probeDoubleSubmit } from "./double-submit";
import { reproduceFailure } from "./reproduce";
import { compareBaseline } from "./baseline";
import { buildDiscoveredContext, finalizeRunArtifacts } from "./run-artifacts";
import { defangLinks, defangStep, linkHosts } from "./links";
import {
  buildPrContextBlock,
  buildProjectContextBlock,
  changedFilesTrace,
  flowInstructions,
  SYSTEM,
  SYSTEM_PROMPT_VERSION,
  TOOL_SCHEMA_VERSION,
} from "./prompt";

export interface RunFlowOptions {
  /**
   * Page diff mode (agent/page-diff.ts): when staying on the same page, the changed lines go
   * instead of the full page. PAGE_DIFF_ENABLED (default off) if not given.
   */
  pageDiff?: boolean;
  /**
   * Performance measurement of visited pages (browser/performance.ts); not shown to the model,
   * goes to the report through RunResult.performance. PERF_METRICS_ENABLED if not given.
   */
  perfMetrics?: boolean;
  /** WCAG audit on tested pages (axe-core). AXE_AUDIT_ENABLED if not given. */
  wcagAudit?: boolean;
  /** Cache of the action steps of passing runs (Redis or memory). */
  stepCache?: StepCache | null;
  /** Optional decide function, so unit/integration tests can stub the model layer. */
  decideFn?: typeof decide;
  /**
   * External array the run's steps are appended to.
   * If `index.ts` passes it, every step taken so far can be sent to the `api` from the `catch`
   * block even on an unexpected exception (`error`).
   */
  steps?: StepResult[];
  /** Uploads the masked PNG screenshot taken when a step or the run fails to the api. */
  onScreenshot?: (stepIndex: number, png: Buffer) => Promise<string | undefined>;
  /** Exports the (masked) fine-tuning training trace collected in the run and returns its key. */
  onTrainingTrace?: (
    trace: RunTrainingTrace,
  ) => Promise<string | undefined> | string | undefined | void;
  /** Reports the (masked) project context discovered during the run. */
  onDiscoveredContext?: (context: DiscoveredProjectContext) => Promise<void> | void;
  /** To turn training trace collection on or off explicitly in tests (default: `env.trainingTraceEnabled`). */
  collectTrainingTrace?: boolean;
  /**
   * While collecting a trace, receives its raw events (start, turns, values to mask): if the run
   * process crashes the trace is completed from them in the main process (training/trace-copy.ts).
   */
  traceMirror?: TraceMirror;
  /** Vercel protection secret and test accounts (access.ts). Kept in memory only. */
  access?: RunAccess;
  /**
   * The problem of a failed run is retried in a clean browser (agent/reproduce.ts).
   * REPRO_CHECK_ENABLED (default on) if not given.
   */
  reproCheck?: boolean;
  /** In tests: base comparison (BASELINE_COMPARE_ENABLED if not given). */
  baselineCompare?: boolean;
  /**
   * When the model says passed=true, the final submit button is double-clicked in a clean browser
   * (agent/double-submit.ts). If not given, the job's project setting (RunJob.doubleSubmitProbe) or
   * DOUBLE_SUBMIT_PROBE_ENABLED (default off).
   */
  doubleSubmitProbe?: boolean;
  /**
   * The run's video (sensitive fields masked). If `dir` is given the session is recorded; when the
   * run ends the video file to keep is passed to `onVideo`. The file then belongs to the caller
   * (upload and delete it). A video that isn't kept is deleted here.
   */
  video?: {
    dir: string;
    /** "failures" (default): only videos of failed / error runs are kept. */
    keep?: "failures" | "always";
    onVideo: (filePath: string, status: RunResult["status"]) => Promise<void> | void;
    /** The file's path once recording starts: a partial video can be found here if the process crashes. */
    onStart?: (filePath: string) => void;
  };
}

/**
 * After the browser closes (only then is the video written to disk) hands the video to the caller
 * or deletes it. Video errors never affect the run's result.
 */
async function handOverVideo(
  session: { videoPath(): Promise<string | undefined> },
  status: RunResult["status"],
  video: RunFlowOptions["video"],
): Promise<void> {
  if (!video) return;
  const file = await session.videoPath();
  if (!file) return;
  const keep = video.keep === "always" || status === "failed" || status === "error";
  if (!keep) {
    await rm(file, { force: true }).catch(() => {});
    return;
  }
  try {
    await video.onVideo(file, status);
  } catch (err) {
    console.warn(`[worker] couldn't hand over the video:`, err);
  }
}

/** Takes and uploads a masked screenshot of the failed step; returns undefined without breaking the run otherwise. */
async function tryCaptureErrorScreenshot(
  page: Page,
  stepIndex: number,
  onScreenshot?: RunFlowOptions["onScreenshot"],
): Promise<string | undefined> {
  if (!onScreenshot) return undefined;
  try {
    const png = await captureMaskedScreenshot(page);
    return await onScreenshot(stepIndex, png);
  } catch {
    return undefined;
  }
}

/**
 * Adds a final step to a run that ended without the model saying "finish" (timeout, max_steps, error).
 * These steps aren't counted as model steps; they show in the report why the run ended.
 */
async function recordTerminalStep(
  page: Page,
  steps: StepResult[],
  action: string,
  summary: string,
  onScreenshot?: RunFlowOptions["onScreenshot"],
): Promise<void> {
  const index = steps.length;
  const screenshotKey = await tryCaptureErrorScreenshot(page, index, onScreenshot);
  steps.push({
    index,
    action,
    detail: summary,
    ok: false,
    startedAt: new Date().toISOString(),
    durationMs: 0,
    ...(screenshotKey ? { screenshotKey } : {}),
  });
}

/** The reason an unfinished run stopped (within the schema's length limits). */
function incompleteAt(reason: string, path: string, kind?: string): RunIncomplete {
  return { reason, path: path.slice(0, 300), ...(kind ? { kind } : {}) };
}

/** Converts Anthropic usage to the turn usage in the training trace. */
function buildTurnUsage(usage: Partial<Anthropic.Messages.Usage> | undefined) {
  if (!usage) return undefined;
  return {
    inputTokens: usage.input_tokens ?? 0,
    outputTokens: usage.output_tokens ?? 0,
    cacheReadTokens: usage.cache_read_input_tokens ?? 0,
    cacheWriteTokens: usage.cache_creation_input_tokens ?? 0,
  };
}

/** Strips secret values from the model's response before writing it to the training trace. */
function sanitizeAssistantContent(
  blocks: Anthropic.Messages.ContentBlock[],
  scrubber: SecretScrubber,
  toolUseId?: string,
  safeToolInput?: Record<string, unknown>,
): Array<Record<string, unknown>> {
  return blocks.map((block) => {
    const plain = { ...block } as Record<string, unknown>;
    if (block.type === "tool_use" && block.id === toolUseId && safeToolInput) {
      plain.input = safeToolInput;
    }
    return scrubber.scrubValue(plain);
  });
}

/**
 * Runs the given test flow in a real browser.
 *
 * Result types (W2):
 * - The model says `finish(passed: true)` -> `passed`
 * - The model says `finish(passed: false)`, or the step or time limit is exceeded -> `failed`
 * - The browser can't open, the first page can't load, or an Anthropic API error -> throws
 *   (or returns `error` if the model doesn't call a tool); `error` counts as an unfinished test.
 */
export async function runFlow(
  job: RunJob,
  meter: UsageMeter = new UsageMeter(env.model),
  onEvent?: (event: RunEvent) => Promise<void> | void,
  options?: RunFlowOptions,
): Promise<RunResult> {
  const runStartedAt = Date.now();
  const stepCache = env.stepCacheEnabled ? (options?.stepCache ?? null) : null;
  const decideFn = options?.decideFn ?? decide;
  const modelBudget = job.modelBudgetUsd ?? env.maxRunModelCostUsd;
  let noToolNudges = 0;

  // The api already checked; the worker doesn't blindly trust queue data.
  // In local development (ALLOW_PRIVATE_TARGETS=true) this check is skipped for localhost tests.
  if (!env.allowPrivateTargets) {
    await assertPublicUrl(job.baseUrl);
  }

  // Time spent waiting on the model's rate limit doesn't count toward the test's time: our limit
  // shouldn't turn the run into a "failed" (timeout)
  const modelWait = new WaitBudget(runStartedAt + env.runTimeoutMs, env.modelWaitMs);
  const deadline = () => modelWait.deadline;
  const packs = await loadPacks();
  const access = options?.access ?? NO_ACCESS;
  // Device: desktop (default) or a mobile phone; on mobile, horizontal overflow is noted in the view
  const device = deviceProfile(job.device);
  // Browser language and time zone (the worker default and the server's if not in the job; locale.ts)
  const browserLoc = browserLocale(job);
  const session = await openSession(env.headless, {
    locale: browserLoc.locale,
    ...(browserLoc.timezoneId ? { timezoneId: browserLoc.timezoneId } : {}),
    ...previewSessionOptions(job.baseUrl, access),
    device,
    ...(options?.video ? { recordVideoDir: options.video.dir } : {}),
  });
  if (options?.video?.onStart) {
    const file = await session.videoPath().catch(() => undefined);
    if (file) options.video.onStart(file);
  }
  // Errors not visible on screen (the site's own JS errors and 5xx responses): listening starts
  // before the first page load so ones during opening aren't missed
  const pageProblems = watchPageProblems(session.page, job.baseUrl);
  // The site's rate limit (429): waited out in observation, the run stops if it persists (browser/rate-limit.ts)
  const rateLimit = watchRateLimit(session.page, job.baseUrl);
  // Double submission: a single action sending the same request several times at once (duplicate-requests.ts)
  const duplicates = watchDuplicateRequests(session.page.context(), job.baseUrl);
  // Page performance: listening starts before the first load; measuring never breaks the run
  const perf =
    (options?.perfMetrics ?? env.perfMetricsEnabled)
      ? await watchPerformance(session.page.context(), job.baseUrl).catch(() => null)
      : null;
  // Briefly shown messages (toasts, "Saved"): listened for before the first load
  const liveMessages = await watchLiveMessages(session.page.context()).catch(() => null);
  const steps: StepResult[] = options?.steps ?? [];
  // Whether the video is kept depends on the run's result (written by endRun)
  let finalStatus: RunResult["status"] = "error";
  // finish warnings and the repeated-check guard (finish-guard.ts); false-alarm matching uses the
  // current page
  // Actions repeated from the same page state (repeat-actions.ts)
  const repeats = new RepeatedActions();
  const guard = new FinishGuard({
    falseAlarms: job.projectContext?.falseAlarms ?? [],
    currentPath: () => pathOf(toolCtx.page.url()).split("?")[0]!,
    github: job.github,
    overflowMeasured: device.mobile,
  });
  const toolCtx: ToolContext = {
    page: session.page,
    baseUrl: job.baseUrl,
    packs,
    activeFrame: null,
    accounts: access.accounts,
    looks: { used: 0 },
    locale: browserLoc.locale,
    // Irreversible actions (deleting accounts/data, cancelling subscriptions) are allowed only if
    // the instructions explicitly ask; the PR text and the page can't unlock them (browser/destructive.ts)
    allowedDestructive: allowedDestructive(flowInstructions(job)),
  };
  // Tabs and windows: if the site opens a new tab it becomes active, if it closes we return to the
  // opener; the agent's tools and view always look at the active tab
  toolCtx.tabs = new BrowserTabs(
    session.page.context(),
    session.page,
    (page) => {
      toolCtx.page = page;
      toolCtx.activeFrame = null;
    },
    toolCtx.allowedDestructive,
  );
  const tabs = toolCtx.tabs;
  // Page diff mode: option > PAGE_DIFF_ENABLED > PAGE_DIFF_SHARE canary (page-diff.ts)
  const pageDiffMode =
    options?.pageDiff ?? choosePageDiffMode(env.pageDiffEnabled, env.pageDiffShare);
  if (options?.pageDiff === undefined && !env.pageDiffEnabled && env.pageDiffShare > 0) {
    console.log(
      `[worker] ${job.runId}: page diff mode ${pageDiffMode ? "on" : "off"} (canary, share ${env.pageDiffShare})`,
    );
  }
  // Payment provider notes: only providers known up front or traced on the opening page go into
  // the first prompt. When a payment form opens later (cart -> checkout) that provider's notes are
  // added with that observation; if the form is from a live environment, a warning is given once.
  // null: the first prompt isn't built yet (cache replay), no scanning.
  let promptedProviders: Set<string> | null = null;
  const liveWarned = new Set<string>();
  // Providers seen as live get no test card/OTP and the card field isn't typed into (tools.ts)
  toolCtx.liveProviders = liveWarned;
  const pageSignals = async (): Promise<PageSignals> => ({
    html: await toolCtx.page.content().catch(() => ""),
    urls: [toolCtx.page.url(), ...toolCtx.page.frames().map((f) => f.url())],
  });
  const newProviderNotes = async (): Promise<string[]> => {
    if (!promptedProviders || packs.length === 0) return [];
    const signals = await pageSignals();
    const notes: string[] = [];
    for (const pack of detectProviders(packs, signals)) {
      observedProviders.add(pack.provider);
      if (!promptedProviders.has(pack.provider)) {
        promptedProviders.add(pack.provider);
        notes.push(
          `Payment provider detected on this page: ${pack.provider}. Provider notes:\n${providerNotes(pack)}`,
        );
      }
      if (!liveWarned.has(pack.provider) && providerEnvironment(pack, signals) === "live") {
        liveWarned.add(pack.provider);
        notes.push(liveEnvironmentNote(pack));
      }
    }
    return notes;
  };
  // Only prefix actions that ran successfully (`ok: true`) and contain no sensitive data are collected.
  // When a sensitive `fill` step is reached, neither it nor anything after is cached; so plain-text
  // passwords/cards/OTPs are never stored in Redis and control goes to the model at the sensitive step.
  const successfulActions: CachedStep[] = [];
  // Result of the cache lookup and replay (HIT / MISS report; read by endRun)
  let cacheLookup: StepCacheLookup | null = null;
  let cacheReplay: { stop: ReplayStop; replayed: number } | null = null;
  let cachingBlocked = false;
  const flowKey = buildFlowCacheKey(job);
  const collectTrace = options?.collectTrainingTrace ?? env.trainingTraceEnabled;
  const traceMirror = collectTrace ? options?.traceMirror : undefined;
  const scrubber = new SecretScrubber(traceMirror);
  // Passwords and the Vercel secret are masked if they appear on the page, in an error message or in the trace
  for (const acc of access.accounts) {
    scrubber.registerSecret(acc.password, "password");
    for (const s of acc.totpSecret ? totpSecretValues(acc.totpSecret) : []) {
      scrubber.registerSecret(s, "token");
    }
  }
  for (const secret of accessSecrets(access)) scrubber.registerSecret(secret, "token");
  // The test account's session: if it drops mid-run the worker signs in again once (session-drop.ts)
  const signIn = new SessionWatcher({ baseUrl: job.baseUrl, accounts: access.accounts });
  // The observation sent to the model after each action (observation.ts)
  const brokenData = collectTrace ? new BrokenDataFindings(() => recordedCalls) : undefined;
  // WCAG audit (axe-core): once per tested page, report only
  const wcag = (options?.wcagAudit ?? env.axeAuditEnabled) ? new WcagAuditor(job.baseUrl) : null;
  const observer = new Observer({
    ...(brokenData ? { brokenData } : {}),
    ...(liveMessages ? { liveMessages, showBriefMessages: env.briefMessagesEnabled } : {}),
    toolCtx,
    tabs,
    pageProblems,
    duplicates,
    baseUrl: job.baseUrl,
    rateLimit,
    session: signIn,
    totp: new TotpEntrant(job.baseUrl),
    ...(wcag ? { wcag } : {}),
    deadline: () => deadline(),
    perf,
    scrubber,
    accounts: access.accounts,
    checkOverflow: device.mobile,
    pageDiff: pageDiffMode,
    stepCount: () => steps.length,
    providerNotes: newProviderNotes,
  });
  const observedProviders = new Set<string>();
  const bufferedReplayTurns: Array<Omit<TrainingTraceTurn, "turnIndex">> = [];
  let traceCollector: TrainingTraceCollector | null = null;
  // Tool calls run in the run (raw input, in memory only): a failed run's problem is reproduced
  // with them (reproduce.ts)
  const recordedCalls: RecordedCall[] = [];
  // Unusable controls measured on failed clicks/hovers (browser/control-visibility.ts): the model
  // doesn't see them; evidence in the reproduction, a signal in the result and the training trace
  const controlFindings: ControlFinding[] = [];
  // Screenshots of pages opened for the first time (visual comparison, in the api)
  const pageSnapshots: PageSnapshot[] = [];
  const snappedPages = new Set<string>();
  // The first page's <html lang> value (RunResult.siteLanguage)
  let siteLanguage: string | undefined;
  let reproduction: RunReproduction | undefined;
  let baseline: RunBaseline | undefined;
  // Double-click check: undefined = not tried, null = no submit click to try
  let doubleSubmit: DoubleSubmitProbe | null | undefined;

  const createTraceCollector = (
    initialStaticContext: string,
    projectContextIncluded: boolean,
    initialPageProblems: PageProblem[] = [],
    initialBrowserEvents: BrowserEvent[] = [],
    initialDuplicateRequests: DuplicateRequest[] = [],
    initialCaptcha: Pick<
      Observation["trace"],
      | "captcha"
      | "captchaNote"
      | "emailWall"
      | "emailWallNote"
      | "smsWall"
      | "smsWallNote"
      | "rateLimit"
      | "rateLimitNote"
    > = {},
  ) => {
    if (!collectTrace) return null;
    const collector = new TrainingTraceCollector(
      {
        runId: job.runId,
        model: meter.model,
        systemPromptVersion: SYSTEM_PROMPT_VERSION,
        toolSchemaVersion: TOOL_SCHEMA_VERSION,
        systemPrompt: SYSTEM,
        toolDefinitions,
        baseUrl: job.baseUrl,
        flow: job.flow,
        initialStaticContext,
        projectContextIncluded,
        ...(job.github?.repo ? { githubRepo: job.github.repo } : {}),
        device: device.id,
        pageDiffMode,
        ...(browserLoc.custom
          ? {
              locale: browserLoc.locale,
              ...(browserLoc.timezoneId ? { timezoneId: browserLoc.timezoneId } : {}),
            }
          : {}),
        ...(job.github?.changedFiles?.length ? changedFilesTrace(job.github) : {}),
        ...(initialPageProblems.length ? { initialPageProblems } : {}),
        ...(initialBrowserEvents.length ? { initialBrowserEvents } : {}),
        ...(initialDuplicateRequests.length ? { initialDuplicateRequests } : {}),
        ...(initialCaptcha.captcha ? { initialCaptcha: initialCaptcha.captcha } : {}),
        ...(initialCaptcha.captchaNote ? { initialCaptchaNote: initialCaptcha.captchaNote } : {}),
        ...(initialCaptcha.emailWall ? { initialEmailWall: true } : {}),
        ...(initialCaptcha.emailWallNote
          ? { initialEmailWallNote: initialCaptcha.emailWallNote }
          : {}),
        ...(initialCaptcha.smsWall ? { initialSmsWall: true } : {}),
        ...(initialCaptcha.smsWallNote ? { initialSmsWallNote: initialCaptcha.smsWallNote } : {}),
        ...(initialCaptcha.rateLimit ? { initialRateLimit: initialCaptcha.rateLimit } : {}),
        ...(initialCaptcha.rateLimitNote
          ? { initialRateLimitNote: initialCaptcha.rateLimitNote }
          : {}),
      },
      traceMirror,
    );
    for (const replayTurn of bufferedReplayTurns) {
      collector.recordTurn(replayTurn);
    }
    return collector;
  };

  /** The run's settings for a clean session independent of the run (clean-session.ts). */
  const cleanSessionDeps = () => ({
    baseUrl: job.baseUrl,
    packs,
    access,
    session: {
      device,
      locale: browserLoc.locale,
      ...(browserLoc.timezoneId ? { timezoneId: browserLoc.timezoneId } : {}),
      ...previewSessionOptions(job.baseUrl, access),
    },
    headless: env.headless,
    previewReadyTimeoutMs: env.previewReadyTimeoutMs,
  });

  /**
   * The problem found is retried in a clean browser (reproduce.ts); the result doesn't change the
   * run's result, it's added to the report and the training trace as a signal.
   */
  const tryReproduce = async (): Promise<void> => {
    if (!(options?.reproCheck ?? env.reproCheckEnabled)) return;
    reproduction = await reproduceFailure({
      calls: recordedCalls,
      pageProblems: pageProblems.all(),
      visualFindings: observer.visual.all(),
      maskText: (t) => maskAccountPasswords(scrubber.maskRegistered(t), access.accounts),
      ...cleanSessionDeps(),
      deadline: deadline(),
    });
    console.log(
      `[worker] ${job.runId}: reproduction ${reproduction.status}${
        reproduction.reason ? ` (${reproduction.reason})` : ""
      }, ${reproduction.replayedSteps} steps, ${reproduction.durationMs} ms`,
    );
    await tryBaseline();
  };

  /**
   * The reproduced problem is also looked for in the base branch's environment (baseline.ts): did
   * it exist before the PR. Doesn't change the run's result.
   */
  const tryBaseline = async (): Promise<void> => {
    const baselineUrl = job.baselineUrl;
    if (!baselineUrl || !(options?.baselineCompare ?? env.baselineCompareEnabled)) return;
    const pageProblemsSeen = pageProblems.all();
    const visualSeen = observer.visual.all();
    baseline = await compareBaseline({
      runBaseUrl: job.baseUrl,
      baselineUrl,
      calls: recordedCalls,
      reproduction,
      replay: (calls, url) => {
        const deps = cleanSessionDeps();
        return reproduceFailure({
          calls,
          pageProblems: pageProblemsSeen,
          visualFindings: visualSeen,
          maskText: (t) => maskAccountPasswords(scrubber.maskRegistered(t), access.accounts),
          ...deps,
          baseUrl: url,
          session: { ...deps.session, ...previewSessionOptions(url, access) },
          deadline: deadline(),
        });
      },
    });
    console.log(
      `[worker] ${job.runId}: baseline comparison ${baseline.status}${
        baseline.reason ? ` (${baseline.reason})` : ""
      }${baseline.replay ? `, ${baseline.replay.replayedSteps} steps` : ""}`,
    );
  };

  /** Ends the run: masks steps/summary one last time, exports the trace and context, returns the result. */
  const endRun = async (
    status: RunResult["status"],
    summary: string,
    discoveredContext: DiscoveredProjectContext | undefined,
    collector: TrainingTraceCollector | null = traceCollector,
    /** The run is unfinished: `status` "error" is sent, the api records `incomplete`. */
    incomplete?: RunIncomplete,
  ): Promise<RunResult> => {
    finalStatus = status;
    // A dropped session doesn't count as the tested step's problem but is noted separately in the report
    const dropNote = sessionDropSummary(signIn.drops);
    if (dropNote) summary = `${summary} ${scrubber.scrub(dropNote)}`;
    const usage = meter.snapshot();
    const durationMs = Date.now() - runStartedAt;
    const stepCacheReport = buildStepCacheReport(cacheLookup, cacheReplay, usage);
    if (stepCacheReport) {
      console.log(
        `[worker] ${job.runId}: step cache ${stepCacheReport.status.toUpperCase()}` +
          (stepCacheReport.reason ? ` (${stepCacheReport.reason})` : "") +
          `, ${stepCacheReport.replayedSteps}/${stepCacheReport.cachedSteps} steps` +
          (stepCacheReport.estimatedSavedTokens
            ? `, ~${stepCacheReport.estimatedSavedTokens} tokens saved`
            : ""),
      );
    }
    // Evidence of a failed run: does the problem rest on a check / measurement, or only on narration
    const runEvidence =
      status === "failed"
        ? await guard
            .evidence(evidence(), Boolean(toolCtx.looks && toolCtx.looks.used > 0))
            .catch(() => undefined)
        : undefined;
    // Selectors come from the site: masked
    await wcag?.settle();
    const wcagAudit =
      wcag && wcag.pages > 0
        ? { pages: wcag.pages, findings: scrubber.scrubValue(wcag.all()) }
        : undefined;
    // URLs are masked too (the path may contain a token-like value); the measurement is skipped on error
    const pagePerf = perf
      ? await perf.results(toolCtx.page, (s) => scrubber.scrub(s)).catch(() => [])
      : [];
    const artifacts = await finalizeRunArtifacts({
      traceCollector: collector,
      scrubber,
      status,
      summary,
      steps,
      usage,
      durationMs,
      discoveredContext,
      visualFindings: observer.visual.all(),
      accessibilityFindings: observer.accessibility.all(),
      ...(wcagAudit ? { wcagAudit } : {}),
      controlFindings,
      ...(brokenData ? { brokenData: brokenData.all() } : {}),
      ...(reproduction ? { reproduction } : {}),
      ...(baseline ? { baseline } : {}),
      ...(runEvidence ? { evidence: runEvidence } : {}),
      ...(doubleSubmit ? { doubleSubmit } : {}),
      ...(incomplete ? { incomplete } : {}),
      ...(signIn.drops.length ? { sessionDrops: scrubber.scrubValue(signIn.drops) } : {}),
      ...(stepCacheReport ? { stepCache: stepCacheReport } : {}),
      options,
    });
    // In text going to the PR comment, test page and notifications, non-preview URLs aren't
    // clickable (agent/links.ts); the training trace was written raw above
    const hosts = linkHosts([job.baseUrl, ...access.accounts.map((a) => a.loginUrl)]);
    return {
      status,
      summary: defangLinks(artifacts.summary, hosts),
      steps: steps.map((s) => defangStep(s, hosts)),
      usage,
      durationMs,
      ...(artifacts.discoveredContext ? { discoveredContext: artifacts.discoveredContext } : {}),
      ...(artifacts.trainingTraceKey ? { trainingTraceKey: artifacts.trainingTraceKey } : {}),
      ...(pagePerf.length ? { performance: pagePerf } : {}),
      ...(siteLanguage ? { siteLanguage } : {}),
      // Unlabeled controls: don't change the result, shown as info in the PR comment and on the test page
      ...(artifacts.accessibilityFindings?.length
        ? { accessibility: artifacts.accessibilityFindings }
        : {}),
      ...(wcagAudit ? { wcagAudit } : {}),
      ...(pageSnapshots.length ? { pageSnapshots } : {}),
      ...(controlFindings.length
        ? { controlFindings: scrubber.scrubValue(controlFindings.slice(0, 10)) }
        : {}),
      ...(reproduction ? { reproduction } : {}),
      ...(baseline ? { baseline } : {}),
      ...(runEvidence ? { evidence: runEvidence } : {}),
      ...(doubleSubmit ? { doubleSubmit } : {}),
      // The path comes from the site: masked
      ...(incomplete ? { incomplete: scrubber.scrubValue(incomplete) } : {}),
      ...(signIn.drops.length ? { sessionDrops: scrubber.scrubValue(signIn.drops) } : {}),
      ...(stepCacheReport ? { stepCache: stepCacheReport } : {}),
    };
  };

  /** A run that ended without the model saying `finish`: records the last step (with a screenshot) and ends. */
  const endWithTerminalStep = async (
    action: string,
    status: RunResult["status"],
    summary: string,
    collector: TrainingTraceCollector | null = traceCollector,
    incomplete?: RunIncomplete,
  ): Promise<RunResult> => {
    await recordTerminalStep(toolCtx.page, steps, action, summary, options?.onScreenshot);
    return endRun(
      status,
      summary,
      buildDiscoveredContext(
        observedProviders,
        [],
        [],
        summary,
        scrubber,
        observer.pageLog,
        observer.pageMap,
      ),
      collector,
      incomplete,
    );
  };

  /**
   * The model keeps repeating the same checks or actions without progress: instead of spending tokens
   * until the step limit, finish with the problems found. Without problems the result is our fault
   * and becomes `error`. The finish step is `repeating_checks`, which the api recognizes.
   */
  const stopRepeating = async (what: "checks" | "actions"): Promise<RunResult> => {
    const problems = guard.failureMessages();
    if (problems.length > 0) {
      await tryReproduce();
      return endWithTerminalStep(
        "repeating_checks",
        "failed",
        `Problems found: ${problems.join(" ; ")}. The test stopped early because the agent kept repeating the same ${what}.`,
      );
    }
    return endWithTerminalStep(
      "repeating_checks",
      "error",
      `The test agent kept repeating the same ${what} and stopped before finishing.`,
    );
  };

  /**
   * A CAPTCHA blocking the flow (image puzzle, bot protection interstitial): Detectline doesn't solve
   * it, the run stops. Without problems found the run is unfinished (`incomplete`, not failed); with
   * problems, `failed` (browser/captcha.ts).
   */
  const stopAtCaptcha = async (kind: CaptchaKind, path: string): Promise<RunResult> => {
    const problems = guard.failureMessages();
    if (problems.length > 0) {
      await tryReproduce();
      return endWithTerminalStep("error", "failed", captchaStopSummary(kind, path, problems));
    }
    return endWithTerminalStep(
      "error",
      "error",
      captchaStopSummary(kind, path),
      undefined,
      incompleteAt("captcha", path, kind),
    );
  };

  /**
   * The site's rate limit (HTTP 429) persisted despite waiting: the run stops. Without problems found
   * it's unfinished (`incomplete`, not failed); with problems, `failed` (browser/rate-limit.ts).
   */
  const stopAtRateLimit = async (path: string): Promise<RunResult> => {
    const problems = guard.failureMessages();
    if (problems.length > 0) {
      await tryReproduce();
      return endWithTerminalStep("error", "failed", rateLimitStopSummary(path, problems));
    }
    return endWithTerminalStep(
      "error",
      "error",
      rateLimitStopSummary(path),
      undefined,
      incompleteAt("rate_limited", path),
    );
  };

  /** Problems measured on the site (finish-guard.ts). */
  const evidence = () => ({
    pageProblems,
    visualFindings: observer.visual.all(),
    duplicateRequests: duplicates.all(),
    ...(doubleSubmit ? { doubleSubmit } : {}),
    controlFindings,
  });

  /**
   * A run that hit a limit (time, steps, model budget): `failed` if problems were seen on the site; with
   * no evidence the test simply couldn't finish (`error`: doesn't block the PR).
   */
  const endAtLimit = async (
    action: "timeout" | "max_steps" | "budget",
    summary: string,
    collector: TrainingTraceCollector | null = traceCollector,
  ): Promise<RunResult> => {
    const failed = await guard.hasEvidence(evidence());
    // A run that ended at the step limit may have failed checks too (the model didn't reach finish)
    if (failed && action === "max_steps") await tryReproduce();
    return endWithTerminalStep(action, failed ? "failed" : "error", summary, collector);
  };

  const timeoutSummary = `The test hit its time limit (${Math.round(env.runTimeoutMs / 1000)} s) before finishing.`;

  try {
    // If the preview isn't ready yet (cold start, 5xx) it's retried at short intervals; if it never
    // opens the run ends as `error` with a clear message, without calling the model. 503s from
    // failed attempts don't count as the site's problem.
    await openFirstPage(toolCtx.page, job.baseUrl, {
      timeoutMs: Math.min(env.previewReadyTimeoutMs, Math.max(0, deadline() - Date.now())),
      beforeRetry: () => {
        pageProblems.reset();
        duplicates.reset();
        rateLimit.reset();
      },
      log: (m) => console.log(`[worker] ${job.runId}: ${m}`),
    });
    // The site's own language (<html lang>): the api uses it in later tests if the project has no language set
    siteLanguage = siteLanguageOf(
      (await toolCtx.page
        .evaluate("document.documentElement.getAttribute('lang')")
        .catch(() => null)) as string | null,
    );

    // Stage 1: if the cache has recorded action steps, replay them without asking the model (0 tokens)
    // (replay.ts). The `finish` decision never comes from the cache.
    if (stepCache) {
      cacheLookup = stepCache.lookup
        ? await stepCache.lookup(flowKey).catch((): StepCacheLookup => ({ steps: null }))
        : { steps: await stepCache.get(flowKey).catch(() => null) };
    }
    const cachedSteps = cacheLookup?.steps ?? null;
    let replaySummaryLines: string[] = [];
    let replayBrokenNote = "";
    if (cachedSteps && cachedSteps.length > 0) {
      const replay = await replayCachedSteps({
        cachedSteps,
        maxSteps: env.maxSteps,
        deadline: deadline(),
        baseUrl: job.baseUrl,
        toolCtx,
        scrubber,
        guard,
        collectTrace,
        checkOverflow: device.mobile,
        steps,
        bufferedTurns: bufferedReplayTurns,
        observedProviders,
        successfulActions,
        recordCall: (call) => recordedCalls.push(call),
        onEvent,
        captureErrorScreenshot: (stepIndex) =>
          tryCaptureErrorScreenshot(toolCtx.page, stepIndex, options?.onScreenshot),
      });
      if (replay.timedOut) {
        return await endAtLimit(
          "timeout",
          timeoutSummary,
          createTraceCollector(
            `Flow: ${job.flow.name}\nInstructions: ${flowInstructions(job)}`,
            false,
          ),
        );
      }
      cacheReplay = { stop: replay.stop, replayed: replay.replayed };
      replaySummaryLines = replay.summaryLines;
      replayBrokenNote = replay.brokenNote;
      if (replay.cachingBlocked) cachingBlocked = true;
    }

    // For runs triggered by a PR comment, the first 2,000 characters of the PR title and description,
    // and the cached project context if any, are added to the first message inside delimiting tags
    // against prompt injection (W4). The page view is kept as a separate text block so the
    // instructions stay while only the old page view is trimmed in later steps.
    const prHeader = job.github ? `${buildPrContextBlock(job.github)}\n` : "";
    const projectContextBlock = job.projectContext
      ? buildProjectContextBlock(job.projectContext)
      : "";
    const projectHeader = projectContextBlock ? `${projectContextBlock}\n` : "";

    const cacheContext = replayContextNote(replaySummaryLines, replayBrokenNote);

    // Provider notes only come from packages this project appears to use (project context, ones
    // seen in cache replay, page HTML); all of them without a detection.
    const startSignals = await pageSignals();
    const relevantPacks = selectRelevantPacks(packs, {
      providers: [...(job.projectContext?.paymentProviders ?? []), ...observedProviders],
      ...startSignals,
    });
    promptedProviders = new Set(relevantPacks.map((p) => p.provider));
    for (const pack of relevantPacks) {
      if (providerEnvironment(pack, startSignals) === "live") liveWarned.add(pack.provider);
    }
    const knowledge =
      relevantPacks.length > 0
        ? [
            ...relevantPacks.map(providerNotes),
            ...relevantPacks.filter((p) => liveWarned.has(p.provider)).map(liveEnvironmentNote),
          ].join("\n")
        : `(none yet: a payment provider's notes are added when its payment form appears)`;

    const accountsHeader = buildAccountsBlock(access.accounts);
    // Empty on desktop: existing runs' prompts don't change
    const deviceHeader = deviceContextBlock(device) + localeContextBlock(browserLoc);
    const initialStaticContext =
      `${prHeader}${projectHeader}${accountsHeader}${deviceHeader}Flow: ${job.flow.name}\nInstructions: ${flowInstructions(job)}\n\n` +
      `Provider notes:\n${knowledge}${cacheContext}`;

    // Page problems from opening (and from steps replayed from the cache) go with the first observation
    const firstObservation = await observer.observe();
    traceCollector = createTraceCollector(
      initialStaticContext,
      projectContextBlock.length > 0,
      firstObservation.problems,
      firstObservation.events,
      firstObservation.duplicates,
      firstObservation.trace,
    );
    // If the opening page is behind a CAPTCHA (e.g. a Cloudflare interstitial) the model is never called
    if (firstObservation.captcha?.blocking) {
      return await stopAtCaptcha(firstObservation.captcha.kind, observer.lastCaptcha?.path ?? "/");
    }
    if (firstObservation.rateLimitStop) {
      return await stopAtRateLimit(observer.lastRateLimitPath ?? "/");
    }

    const messages: Anthropic.Messages.MessageParam[] = [
      {
        role: "user",
        content: [
          {
            type: "text",
            text: initialStaticContext,
            // This fixed part of the first user message doesn't change across steps, so it's marked
            // for the Anthropic prompt cache; only the Page: block is refreshed in the next step.
            cache_control: { type: "ephemeral" },
          },
          ...firstObservation.blocks,
        ],
      },
    ];

    // The turn counter counts the step budget (AGENT_MAX_STEPS); skipped repeat checks and
    // FinishChallenge turns also use the budget but produce no step. So the step number comes from
    // `steps.length`, not the turn counter: `StepResult.index` always equals its position in the
    // array and `stepIndex` in the trace matches the steps one to one.
    for (let turn = steps.length; turn < env.maxSteps; turn++) {
      if (Date.now() > deadline()) {
        if (modelWait.exhausted) throw new ModelCapacityError();
        return await endAtLimit("timeout", timeoutSummary);
      }
      // Model budget: a test dragging on with an expensive model shouldn't cost more than intended
      if (meter.costUsd() >= modelBudget) {
        return await endAtLimit(
          "budget",
          "The test stopped before finishing because it reached the model spending limit for one run.",
        );
      }

      const stepIndex = steps.length;
      const turnStartedAt = new Date();
      const turnStartMs = Date.now();
      // The page in the trace is always full; if a diff went to the model, that text too (so it can be rebuilt exactly)
      const pageViewTrace = traceCollector ? observer.traceView() : { pageSnapshot: "" };
      if (pageDiffMode) markMovingCacheBreakpoint(messages);

      const response = await decideFn(SYSTEM, messages, toolDefinitions, meter.model, modelWait);
      meter.add(response.usage);
      const turnUsage = buildTurnUsage(response.usage);
      const toolUse = response.content.find(
        (block): block is Anthropic.Messages.ToolUseBlock => block.type === "tool_use",
      );
      const assistantBlocks = response.content.filter(
        (block) => block.type !== "tool_use" || block === toolUse,
      );
      // Safety: if the model still calls several tools, only write the one that ran to history.
      // Every tool_use needs a tool_result in the next message, or the API rejects the request.
      messages.push({
        role: "assistant",
        content: assistantBlocks,
      });
      // Sonnet / Opus can't be forced to call a tool (they don't support tool_choice "any"): if it
      // returns without a tool call it's reminded twice
      if (!toolUse && noToolNudges < 2) {
        noToolNudges += 1;
        messages.push({
          role: "user",
          content: [
            {
              type: "text",
              text: "Continue the test by calling exactly one tool. Call finish when you are done.",
            },
          ],
        });
        continue;
      }
      if (!toolUse) {
        const summary = "The test agent stopped responding before finishing.";
        if (traceCollector) {
          traceCollector.recordTurn({
            kind: "terminal",
            startedAt: turnStartedAt.toISOString(),
            durationMs: Date.now() - turnStartMs,
            ...pageViewTrace,
            assistantContent: sanitizeAssistantContent(assistantBlocks, scrubber),
            ...(turnUsage ? { usage: turnUsage } : {}),
          });
        }
        return await endWithTerminalStep("error", "error", summary);
      }

      // nth / hint are the worker's fields: dropped if they come from the model (tools.ts withoutWorkerFields)
      const rawInput = withoutWorkerFields((toolUse.input ?? {}) as Record<string, unknown>);
      // If the model picked the element by the ref in the view (browser/aria-refs.ts) the action uses
      // role + name + index: guards, the cache and reproduction see that. The trace keeps the model's
      // decision (ref). Must be resolved before another view is taken (a view resets refs)
      const actInput = env.ariaRefsEnabled
        ? await resolveRefInput(toolCtx, toolUse.name, rawInput)
        : rawInput;
      if (toolUse.name === "fill") {
        scrubber.registerSensitiveFill(String(actInput.name ?? ""), String(actInput.value ?? ""));
      }

      // If the same check is requested again without the page changing, it isn't run (finish-guard.ts)
      const skippedMsg = guard.skipMessage(toolUse.name, actInput);
      if (skippedMsg !== null) {
        const skippedObservation = await observer.observe();
        if (traceCollector) {
          const scrubbedInput = scrubber.scrubValue(sanitizeToolInput(toolUse.name, rawInput));
          traceCollector.recordTurn({
            kind: "skipped_duplicate_check",
            startedAt: turnStartedAt.toISOString(),
            durationMs: Date.now() - turnStartMs,
            ...pageViewTrace,
            assistantContent: sanitizeAssistantContent(
              assistantBlocks,
              scrubber,
              toolUse.id,
              scrubbedInput,
            ),
            decision: { toolUseId: toolUse.id, name: toolUse.name, input: scrubbedInput },
            toolResult: { text: scrubber.scrub(skippedMsg), isError: true },
            ...(turnUsage ? { usage: turnUsage } : {}),
            ...skippedObservation.trace,
          });
        }
        // The model keeps repeating the same checks without progress: instead of spending tokens until
        // the step limit, finish with the problems found. Without problems the result is our fault and becomes `error`
        if (guard.repeatingChecks) return await stopRepeating("checks");
        pushObservation(
          messages,
          { type: "tool_result", tool_use_id: toolUse.id, content: skippedMsg, is_error: true },
          skippedObservation.blocks,
          skippedObservation.pageKind,
        );
        continue;
      }

      // Irreversible action (the instructions don't ask for it): not run, not counted as a step, the
      // model is steered back to the flow. The decision stays in the trace and the block is marked separately
      const blockedAction = await blockedDestructiveAction(toolCtx, toolUse.name, actInput);
      if (blockedAction) {
        const blockedMsg = blockedActionMessage(blockedAction.target, blockedAction.category);
        const blockedObservation = await observer.observe();
        if (traceCollector) {
          const scrubbedInput = scrubber.scrubValue(sanitizeToolInput(toolUse.name, rawInput));
          traceCollector.recordTurn({
            kind: "model_step",
            startedAt: turnStartedAt.toISOString(),
            durationMs: Date.now() - turnStartMs,
            ...pageViewTrace,
            assistantContent: sanitizeAssistantContent(
              assistantBlocks,
              scrubber,
              toolUse.id,
              scrubbedInput,
            ),
            decision: { toolUseId: toolUse.id, name: toolUse.name, input: scrubbedInput },
            toolResult: { text: scrubber.scrub(blockedMsg), isError: true },
            ...blockTraceFields(blockedAction.category),
            ...(turnUsage ? { usage: turnUsage } : {}),
            ...blockedObservation.trace,
          });
        }
        pushObservation(
          messages,
          { type: "tool_result", tool_use_id: toolUse.id, content: blockedMsg, is_error: true },
          blockedObservation.blocks,
          blockedObservation.pageKind,
        );
        continue;
      }

      // If the same action is requested a third time from the same page state it isn't run or counted
      // (repeat-actions.ts). If the model asks only for repeats in a row, the run is stopped
      const repeatedMsg = repeats.check(toolUse.name, actInput, observer.currentView);
      if (repeatedMsg !== null) {
        const repeatedObservation = await observer.observe();
        if (traceCollector) {
          const scrubbedInput = scrubber.scrubValue(sanitizeToolInput(toolUse.name, rawInput));
          traceCollector.recordTurn({
            kind: "model_step",
            startedAt: turnStartedAt.toISOString(),
            durationMs: Date.now() - turnStartMs,
            ...pageViewTrace,
            assistantContent: sanitizeAssistantContent(
              assistantBlocks,
              scrubber,
              toolUse.id,
              scrubbedInput,
            ),
            decision: { toolUseId: toolUse.id, name: toolUse.name, input: scrubbedInput },
            toolResult: { text: scrubber.scrub(repeatedMsg), isError: true },
            repeatedAction: true,
            ...(turnUsage ? { usage: turnUsage } : {}),
            ...repeatedObservation.trace,
          });
        }
        if (repeats.stuck) return await stopRepeating("actions");
        pushObservation(
          messages,
          { type: "tool_result", tool_use_id: toolUse.id, content: repeatedMsg, is_error: true },
          repeatedObservation.blocks,
          repeatedObservation.pageKind,
        );
        continue;
      }

      let safeInput = sanitizeToolInput(toolUse.name, rawInput);
      const stepStartedAt = new Date();
      const stepStartMs = Date.now();

      await onEvent?.({ type: "step_started", index: stepIndex, action: toolUse.name });
      // Mutating requests the step started (to find the submit click; double-submit.ts)
      const mutationsBefore = duplicates.mutations();

      let text: string;
      let ok = true;
      let sensitiveStep = false;
      // The measured reason a control action failed (hidden, covered...); null otherwise
      let control: ControlProblem | null = null;
      // The look tool's masked screenshot (goes to the model as an image)
      let lookImage: ToolOutcome["image"];
      try {
        // The page the step was taken on: recorded for page checks during cache replay
        const pathBeforeStep = pagePathOf(toolCtx.page.url());
        // The WCAG audit that runs while the model thinks finishes before the tool changes the page
        await wcag?.settle();
        const outcome = await executeTool(toolCtx, toolUse.name, actInput);
        if (outcome.image) lookImage = outcome.image;
        if (outcome.sanitizedInput) {
          // If picked by ref the trace keeps the model's decision; the masked value comes from the tool
          safeInput =
            actInput === rawInput
              ? outcome.sanitizedInput
              : {
                  ...safeInput,
                  ...("value" in outcome.sanitizedInput
                    ? { value: outcome.sanitizedInput.value }
                    : {}),
                };
        }
        if (outcome.observedProvider) {
          observedProviders.add(outcome.observedProvider);
        }
        if (outcome.secretsToScrub) {
          for (const secret of outcome.secretsToScrub) {
            scrubber.registerSecret(secret.value, secret.tag);
          }
        }
        if (outcome.sensitive) {
          scrubber.hadSensitiveInputs = true;
          sensitiveStep = true;
        }

        if (outcome.finished) {
          // Double-click check: once on the first passed=true, in a clean browser (double-submit.ts)
          if (
            outcome.finished.passed &&
            doubleSubmit === undefined &&
            (options?.doubleSubmitProbe ?? (job.doubleSubmitProbe || env.doubleSubmitProbeEnabled))
          ) {
            doubleSubmit = await probeDoubleSubmit({
              calls: recordedCalls,
              ...cleanSessionDeps(),
              deadline: deadline(),
              livePayment: liveWarned.size > 0,
              clean: (t) => scrubber.scrub(t),
            });
            if (doubleSubmit) {
              console.log(
                `[worker] ${job.runId}: double-click probe ${doubleSubmit.status}${
                  doubleSubmit.reason ? ` (${doubleSubmit.reason})` : ""
                }, ${doubleSubmit.durationMs} ms`,
              );
            }
          }
          // If a model stuck at a CAPTCHA says passed=false without evidence, it isn't the site's problem:
          // the run stays unfinished as "stopped at a CAPTCHA" (incomplete), no warning is asked.
          // The same at an email wall (the inbox can't be opened) with an unsupported passed=false: no
          // problem up to here, the rest couldn't be tested (browser/email-wall.ts)
          // The same for a model stuck at the site's rate limit (429) saying passed=false without evidence:
          // not the site's problem, the run stays unfinished as "hit the rate limit"
          const noEvidenceFail =
            !outcome.finished.passed &&
            (observer.lastCaptcha ||
              observer.emailWallPath ||
              observer.smsWallPath ||
              observer.lastRateLimitPath)
              ? !(await guard.hasEvidence(evidence()))
              : false;
          // If the model is at an email wall right now that's the reason; otherwise the CAPTCHA seen in
          // the run, and failing that the site's rate limit
          // An SMS / 2FA code screen (browser/sms-wall.ts) works like an email wall: if the model is there now
          const emailWallStop = noEvidenceFail ? observer.emailWallPath : null;
          const smsWallStop = noEvidenceFail && !emailWallStop ? observer.smsWallPath : null;
          const captchaStop =
            noEvidenceFail && !emailWallStop && !smsWallStop ? observer.lastCaptcha : null;
          const rateLimitStop =
            noEvidenceFail && !emailWallStop && !smsWallStop && !captchaStop
              ? observer.lastRateLimitPath
              : null;
          const incomplete = emailWallStop
            ? incompleteAt("email_verification", emailWallStop)
            : smsWallStop
              ? incompleteAt("sms_code", smsWallStop)
              : captchaStop
                ? incompleteAt("captcha", captchaStop.path, captchaStop.kind)
                : rateLimitStop
                  ? incompleteAt("rate_limited", rateLimitStop)
                  : undefined;
          // finish warnings (finish-guard.ts): if one isn't satisfied the run doesn't end and the model is warned
          const challengeMsg = incomplete
            ? null
            : await guard.challenge(outcome.finished, {
                ...evidence(),
                scrubber,
                looksUsed: Boolean(toolCtx.looks && toolCtx.looks.used > 0),
                accessibilityFindings: observer.accessibility.all(),
              });
          if (challengeMsg !== null) throw new FinishChallenge(challengeMsg);
          const unresolved = guard.unresolved();
          const finalPassed = Boolean(outcome.finished.passed) && unresolved.length === 0;
          const rawFinalSummary = captchaStop
            ? captchaStopSummary(captchaStop.kind, captchaStop.path)
            : emailWallStop
              ? emailWallStopSummary(emailWallStop)
              : smsWallStop
                ? smsWallStopSummary(smsWallStop)
                : rateLimitStop
                  ? rateLimitStopSummary(rateLimitStop)
                  : !finalPassed && outcome.finished.passed
                    ? `${outcome.finished.summary} (Marked as failed because these checks did not hold: ${unresolved
                        .map((f) => f.message)
                        .join("; ")})`
                    : outcome.finished.summary;
          const finalSummary = scrubber.scrub(rawFinalSummary);
          const scrubbedFinishInput = scrubber.scrubValue(safeInput);

          const finishScreenshotKey = !finalPassed
            ? await tryCaptureErrorScreenshot(toolCtx.page, stepIndex, options?.onScreenshot)
            : undefined;

          const finishStep: StepResult = {
            index: stepIndex,
            action: "finish",
            input: scrubbedFinishInput,
            detail: finalSummary,
            ok: finalPassed,
            startedAt: stepStartedAt.toISOString(),
            durationMs: Date.now() - stepStartMs,
            ...(finishScreenshotKey ? { screenshotKey: finishScreenshotKey } : {}),
          };
          steps.push(finishStep);
          await onEvent?.({ type: "step_finished", step: finishStep });

          // Only runs ending in `passed` have their successful action sequence cached
          if (finalPassed && stepCache && successfulActions.length > 0) {
            await stepCache.save(flowKey, successfulActions);
          }

          if (traceCollector) {
            traceCollector.recordTurn({
              stepIndex,
              kind: "finish",
              startedAt: turnStartedAt.toISOString(),
              durationMs: Date.now() - turnStartMs,
              ...pageViewTrace,
              assistantContent: sanitizeAssistantContent(
                assistantBlocks,
                scrubber,
                toolUse.id,
                scrubbedFinishInput,
              ),
              decision: {
                toolUseId: toolUse.id,
                name: toolUse.name,
                input: scrubbedFinishInput,
              },
              toolResult: { text: scrubber.scrub(outcome.text), isError: false },
              ...(turnUsage ? { usage: turnUsage } : {}),
            });
          }

          // The problem found is retried in a clean browser
          if (!finalPassed && !incomplete) await tryReproduce();

          const discoveredContext = buildDiscoveredContext(
            observedProviders,
            outcome.finished.discoveredFacts ?? [],
            outcome.finished.suggestedFlows ?? [],
            finalSummary,
            scrubber,
            observer.pageLog,
            observer.pageMap,
          );
          return await endRun(
            incomplete ? "error" : finalPassed ? "passed" : "failed",
            finalSummary,
            discoveredContext,
            undefined,
            incomplete,
          );
        }
        text = outcome.text;
        // If a card was requested for a provider with no trace on the page (e.g. the store's own card
        // form, Direct API) that provider's notes go out for the first time with the tool result
        const askedPack = outcome.observedProvider
          ? packs.find((p) => p.provider === outcome.observedProvider)
          : undefined;
        if (askedPack && promptedProviders && !promptedProviders.has(askedPack.provider)) {
          promptedProviders.add(askedPack.provider);
          text += `\n\nProvider notes:\n${providerNotes(askedPack)}`;
        }
        guard.recordSuccess(toolUse.name, stepIndex);
        if (outcome.sensitive) {
          cachingBlocked = true;
        } else if (!cachingBlocked) {
          const cacheEntry = normalizeCachedStep(
            toolUse.name,
            actInput,
            job.baseUrl,
            outcome.sensitive,
            pathBeforeStep,
          );
          if (cacheEntry) successfulActions.push(cacheEntry);
        }
      } catch (err) {
        ok = false;
        const rawErrMsg = stripAnsi(err instanceof Error ? err.message : String(err));
        const errMsg = scrubber.scrub(rawErrMsg);
        text = `Error: ${rawErrMsg}`;
        if (err instanceof FinishChallenge) {
          const challengeObservation = await observer.observe();
          if (traceCollector) {
            const scrubbedChallengeInput = scrubber.scrubValue(safeInput);
            traceCollector.recordTurn({
              kind: "finish_challenge",
              startedAt: turnStartedAt.toISOString(),
              durationMs: Date.now() - turnStartMs,
              ...pageViewTrace,
              assistantContent: sanitizeAssistantContent(
                assistantBlocks,
                scrubber,
                toolUse.id,
                scrubbedChallengeInput,
              ),
              decision: {
                toolUseId: toolUse.id,
                name: toolUse.name,
                input: scrubbedChallengeInput,
              },
              toolResult: { text: errMsg, isError: true },
              ...(turnUsage ? { usage: turnUsage } : {}),
              ...challengeObservation.trace,
            });
          }
          // Not recorded as a step; only feedback goes to the model
          pushObservation(
            messages,
            { type: "tool_result", tool_use_id: toolUse.id, content: rawErrMsg, is_error: true },
            challengeObservation.blocks,
            challengeObservation.pageKind,
          );
          continue;
        }
        guard.recordFailure(toolUse.name, actInput, stepIndex, errMsg);
        // The control action didn't happen: the reason is measured in the browser. The model doesn't see it (the tool result stays the same).
        if (CONTROL_ACTIONS.has(toolUse.name)) {
          control = await diagnoseControl(
            getActiveTarget(toolCtx),
            String(actInput.role ?? ""),
            String(actInput.name ?? ""),
            rawErrMsg,
          );
        }
      }

      // On a failed step a new screenshot is taken; on a look step the screenshot the agent looked at is
      // uploaded (shown next to the step in the dashboard, referenced by key in the training trace)
      const stepScreenshotKey = !ok
        ? await tryCaptureErrorScreenshot(toolCtx.page, stepIndex, options?.onScreenshot)
        : lookImage
          ? await options?.onScreenshot?.(stepIndex, lookImage.png).catch(() => undefined)
          : undefined;

      const scrubbedSafeInput = scrubber.scrubValue(safeInput);
      const scrubbedResultText = scrubber.scrub(text);

      // Regression check: if the recheck id belongs to a known problem, the record's id is added
      const recheckRef = isCheckTool(toolUse.name) ? String(rawInput.recheck ?? "") : "";
      const recheckOf = recheckRef
        ? job.projectContext?.knownBugs?.find((b) => b.ref === recheckRef)?.id
        : undefined;
      const step: StepResult = {
        index: stepIndex,
        action: toolUse.name,
        input: recheckOf ? { ...scrubbedSafeInput, recheckOf } : scrubbedSafeInput,
        detail: scrubbedResultText,
        ok,
        page: pathOf(toolCtx.page.url()).split("?")[0]!,
        startedAt: stepStartedAt.toISOString(),
        durationMs: Date.now() - stepStartMs,
        ...(stepScreenshotKey ? { screenshotKey: stepScreenshotKey } : {}),
      };
      steps.push(step);
      if (control) {
        controlFindings.push({
          step: stepIndex,
          action: toolUse.name,
          role: String(actInput.role ?? "").slice(0, 40),
          name: scrubber.scrub(String(actInput.name ?? "")).slice(0, 200),
          path: step.page ?? "",
          reason: control.reason,
          ...(control.detail ? { detail: scrubber.scrub(control.detail).slice(0, 200) } : {}),
        });
      }
      const recorded: RecordedCall = {
        step: stepIndex,
        tool: toolUse.name,
        input: actInput,
        ok,
        ...(sensitiveStep ? { sensitive: true } : {}),
        ...(control ? { control } : {}),
      };
      recordedCalls.push(recorded);
      // Session tracking: password sign-in and the agent's own sign-out (browser/session-drop.ts)
      signIn.noteAction(toolUse.name, actInput, ok, toolCtx.page.url());
      await onEvent?.({ type: "step_finished", step });

      const stepObservation = await observer.observe();
      // If the site rejected this action's request with a rate limit or dropped the session, the
      // action isn't written to the repeat counter: retrying it isn't being stuck (a persisting limit
      // is stopped by rateLimitStop; for the session, one re-sign-in per run)
      if (stepObservation.trace.rateLimit || stepObservation.trace.sessionDrop) {
        repeats.forgiveLast();
      }
      // Visual comparison: on a successful step, a screenshot of a page seen for the first time (after
      // the page settles). The look step's screenshot is used if there is one; errors don't affect the run
      if (
        ok &&
        env.visualSnapshotsEnabled &&
        options?.onScreenshot &&
        step.page &&
        !snappedPages.has(step.page) &&
        pageSnapshots.length < MAX_PAGE_SNAPSHOTS &&
        !toolCtx.page.isClosed()
      ) {
        snappedPages.add(step.page);
        try {
          const png = lookImage?.png ?? (await captureMaskedScreenshot(toolCtx.page));
          const fingerprint = pageFingerprint(png);
          const key = stepScreenshotKey ?? (await options.onScreenshot(stepIndex, png));
          if (fingerprint && key) {
            pageSnapshots.push({ path: step.page, step: stepIndex, key, fingerprint });
          }
        } catch {
          // couldn't take a screenshot: this page isn't compared
        }
      }
      // The observation waited for the site's pending requests: the step's requests are counted by now
      recorded.mutations = duplicates.mutations() - mutationsBefore;
      if (traceCollector) {
        traceCollector.recordTurn({
          ...stepObservation.trace,
          stepIndex,
          kind: "model_step",
          startedAt: turnStartedAt.toISOString(),
          durationMs: Date.now() - turnStartMs,
          ...pageViewTrace,
          assistantContent: sanitizeAssistantContent(
            assistantBlocks,
            scrubber,
            toolUse.id,
            scrubbedSafeInput,
          ),
          decision: { toolUseId: toolUse.id, name: toolUse.name, input: scrubbedSafeInput },
          toolResult: { text: scrubbedResultText, isError: !ok },
          ...(turnUsage ? { usage: turnUsage } : {}),
          // The screenshot itself isn't written (personal data in plain text can't be masked):
          // size, hash and the key of the masked screenshot in the api
          ...(lookImage
            ? {
                screenshot: {
                  width: lookImage.width,
                  height: lookImage.height,
                  bytes: lookImage.png.length,
                  sha256: lookImage.sha256,
                  ...(stepScreenshotKey ? { key: stepScreenshotKey } : {}),
                },
              }
            : {}),
        });
      }

      guard.afterStep(toolUse.name, rawInput, ok);
      // If a CAPTCHA blocking the flow appeared after the action (image puzzle) the run stops here
      if (stepObservation.captcha?.blocking) {
        return await stopAtCaptcha(stepObservation.captcha.kind, observer.lastCaptcha?.path ?? "/");
      }
      // If the site's rate limit persists despite waiting the run stops here
      if (stepObservation.rateLimitStop) {
        return await stopAtRateLimit(observer.lastRateLimitPath ?? "/");
      }

      // Old views in past messages are removed before the new page view is added (W5); in diff
      // mode the last full page and later diffs stay
      pushObservation(
        messages,
        {
          type: "tool_result",
          tool_use_id: toolUse.id,
          content: lookImage
            ? [
                { type: "text", text },
                {
                  type: "image",
                  source: {
                    type: "base64",
                    media_type: "image/png",
                    data: lookImage.png.toString("base64"),
                  },
                },
              ]
            : text,
          is_error: !ok,
        },
        stepObservation.blocks,
        stepObservation.pageKind,
      );
    }

    return await endAtLimit(
      "max_steps",
      `The test hit its step limit (${env.maxSteps} steps) before finishing.`,
    );
  } catch (err) {
    const rawErrMsg = stripAnsi(err instanceof Error ? err.message : String(err));
    // A crashed page isn't explained to the customer with Playwright's "Target crashed" text
    const crashed = isPageCrash(rawErrMsg) || !session.browser.isConnected();
    const scrubbedErrMsg = crashed ? PAGE_CRASHED_SUMMARY : scrubber.scrub(rawErrMsg);
    await endWithTerminalStep("error", "error", scrubbedErrMsg);
    if (scrubbedErrMsg !== rawErrMsg) {
      throw new Error(scrubbedErrMsg, { cause: err });
    }
    throw err;
  } finally {
    if (modelWait.waitedMs >= 1_000) {
      console.log(
        `[worker] ${job.runId}: waited ${Math.round(modelWait.waitedMs / 1000)} s on the model rate limit`
,
      );
    }
    await session.close();
    await handOverVideo(session, finalStatus, options?.video);
  }
}
