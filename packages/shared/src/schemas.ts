/**
 * Data contracts between services (web, api, worker).
 * Every schema provides both runtime validation (Zod) and a TypeScript type.
 *
 * Migration rule: so services can be deployed without waiting for each other, new fields start
 * as `.optional()`; once both the api and the worker rely on them, `.optional()` is removed.
 */
import { z } from "zod";
import { ModelTier } from "./models";

export const QUEUE_NAME = "runs";
/**
 * Worker heartbeat: every worker process writes this prefix (+ host:pid) to Redis every 20 s and
 * the key expires after 60 s. The api's monitor (monitor.ts) counts the worker as down when no key
 * exists.
 */
export const WORKER_HEARTBEAT_PREFIX = "detectline:worker:hb:";
export const WORKER_HEARTBEAT_TTL_SECONDS = 60;
export interface WorkerHeartbeat {
  at: string;
  active: number;
  concurrency: number;
}

export const RunStatus = z.enum(["queued", "running", "passed", "failed", "error", "cancelled"]);
export type RunStatus = z.infer<typeof RunStatus>;

/** A test flow described in plain words. */
export const Flow = z.object({
  name: z.string().trim().min(1).max(120),
  instructions: z.string().trim().min(1).max(2000),
});
export type Flow = z.infer<typeof Flow>;

/** web -> api: start a new test. */
export const CreateRunRequest = z.object({
  // The format is checked here; "is it public" is checked in the api (@detectline/shared/net)
  baseUrl: z
    .string()
    .trim()
    .max(2000)
    .url()
    .refine((u) => /^https?:\/\//i.test(u), "Only http and https URLs are allowed"),
  flow: Flow,
});
export type CreateRunRequest = z.infer<typeof CreateRunRequest>;

/**
 * A file changed in the PR (from GitHub's `GET /repos/{owner}/{repo}/pulls/{n}/files`).
 * Added to the job so the agent sees what changed and focuses on those pages and flows.
 * The rules are deliberately loose so an unexpected value from the api doesn't fail validation;
 * the worker shortens and cleans it before showing it to the model.
 */
export const ChangedFile = z.object({
  /** File path from the repo root (GitHub: `filename`). */
  path: z.string().min(1).max(4096),
  /** GitHub status: added, removed, modified, renamed, copied, changed, unchanged. */
  status: z.string().max(32).optional(),
  /** The old path for renames (GitHub: `previous_filename`). */
  previousPath: z.string().max(4096).optional(),
  additions: z.number().int().nonnegative().optional(),
  deletions: z.number().int().nonnegative().optional(),
});
export type ChangedFile = z.infer<typeof ChangedFile>;

/**
 * PR context carried by tests started from GitHub (@detectline ...).
 * The PR title and body are added to the first message so the agent understands the change.
 */
export const RunJobGitHub = z.object({
  installationId: z.number().int(),
  /** Full repository name, "owner/name". */
  repo: z.string().min(1),
  prNumber: z.number().int(),
  prTitle: z.string(),
  prBody: z.string(),
  headSha: z.string().min(1),
  /**
   * Files changed in the PR (empty until the api fills it in).
   * GitHub caps this list at 3000 files.
   */
  changedFiles: z.array(ChangedFile).max(3000).optional(),
  /** Total changed files in the PR; larger than `changedFiles` when the api shortened the list. */
  changedFilesTotal: z.number().int().nonnegative().optional(),
  /**
   * Pages the change most likely affects (api: past tests and file names, runs/impact.ts).
   * A guess made without reading code.
   */
  likelyPages: z
    .array(z.object({ page: z.string().max(200), reasons: z.array(z.string().max(160)).max(3) }))
    .max(5)
    .optional(),
});
export type RunJobGitHub = z.infer<typeof RunJobGitHub>;

/** Summary of a page the agent saw during a test (worker/src/agent/page-map.ts). */
export const MappedPage = z.object({
  /** Route pattern, e.g. /orders/:id */
  path: z.string().min(1).max(200),
  title: z.string().max(120),
  headings: z.array(z.string().max(80)).max(5),
  buttons: z.array(z.string().max(80)).max(12),
  fields: z.array(z.string().max(80)).max(12),
  links: z.array(z.string().max(80)).max(12),
});
export type MappedPage = z.infer<typeof MappedPage>;

/** A bug found and fixed before: the agent re-checks it if its path passes there. */
export const KnownBug = z.object({
  /** Short id (B1..B5); the agent passes it as recheck on its check */
  ref: z.string().max(4),
  /** Record id in the api */
  id: z.string().uuid(),
  page: z.string().max(200),
  /** check_amount | assert_text */
  check: z.string().max(20),
  /** The label or text checked */
  target: z.string().max(200),
  /** What was wrong (expected and seen) */
  description: z.string().max(400),
});
export type KnownBug = z.infer<typeof KnownBug>;

/**
 * api -> worker: repository/project context kept in the database.
 * The worker adds it to the first message inside prompt-injection-safe delimiters.
 */
export const ProjectContext = z.object({
  /** Short project summary (stack, payment providers, key rules). */
  summary: z.string().trim().max(4000).optional(),
  /** Project notes learned from earlier tests (discount rules, key routes, etc.). */
  notes: z.array(z.string().trim().min(1).max(500)).max(50).optional(),
  /** Business rules written on the site (discounts, tax, shipping, limits), for check_amount */
  rules: z.array(z.string().trim().min(1).max(500)).max(20).optional(),
  /** Known payment providers (e.g. iyzico, paytr). */
  paymentProviders: z.array(z.string().trim().min(1).max(60)).max(20).optional(),
  /** The repo's app map: pages seen in earlier tests */
  pages: z.array(MappedPage).max(40).optional(),
  /** Bugs found and fixed before (for regression checks, at most 5) */
  knownBugs: z.array(KnownBug).max(5).optional(),
  /** Old reports the team marked "not a bug": the agent doesn't report them again */
  falseAlarms: z.array(KnownBug).max(5).optional(),
  /** When the cached context was last updated (ISO 8601). */
  updatedAt: z.string().optional(),
});
export type ProjectContext = z.infer<typeof ProjectContext>;

/** api -> worker: a queued job. */
/**
 * The device a test runs on. Each test runs on one device; for "desktop and mobile" the api opens
 * two tests. Mobile screen sizes come from Playwright's verified device list (worker:
 * browser/devices.ts).
 */
export const RunDevice = z.enum(["desktop", "galaxy_s24", "pixel_10_pro", "iphone_17_pro"]);
export type RunDevice = z.infer<typeof RunDevice>;
/** The device name shown on screen and in PR comments. */
export const DEVICE_LABEL: Record<RunDevice, string> = {
  desktop: "Desktop",
  galaxy_s24: "Galaxy S24",
  pixel_10_pro: "Pixel 10 Pro",
  iphone_17_pro: "iPhone 17 Pro",
};
/** Mobile devices (for the repo setting and "@detectline mobile"). */
export const MOBILE_DEVICES = ["galaxy_s24", "pixel_10_pro", "iphone_17_pro"] as const;
export type MobileDevice = (typeof MOBILE_DEVICES)[number];

export const RunJob = z.object({
  runId: z.string().uuid(),
  baseUrl: z.string().url(),
  flow: Flow,
  /** Empty for local runs without GitHub (try.ts). */
  github: RunJobGitHub.optional(),
  /** Repository/project context from the database. */
  projectContext: ProjectContext.optional(),
  /**
   * Standing instructions the team wrote on the project page (e.g. "also test checkout on every
   * PR"). Written by the repo's owners; added to the flow instructions.
   */
  teamInstructions: z.array(z.string().trim().min(1).max(500)).max(10).optional(),
  /**
   * Project setting: when the test passes, double-click the final submit button in a clean browser
   * (worker/agent/double-submit.ts). Creates extra records on the preview; off by default.
   */
  doubleSubmitProbe: z.boolean().optional(),
  /**
   * Device (desktop if missing). An unknown value doesn't fail the job; it's ignored and the test
   * runs on desktop.
   */
  device: RunDevice.optional().catch(undefined),
  /** Model (the worker's default, Haiku, if missing) */
  model: ModelTier.optional().catch(undefined),
  /**
   * The browser's language (BCP 47, e.g. "en-US", "de-DE"): the language of the site's users.
   * Defaults to "tr-TR". navigator.language, Accept-Language and the site's Intl formats follow it.
   * An invalid value doesn't fail the job; it's ignored.
   */
  locale: z
    .string()
    .regex(/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8}){0,3}$/)
    .optional()
    .catch(undefined),
  /** The browser's time zone (IANA, e.g. "Europe/Berlin"). Defaults to the worker server's. */
  timezoneId: z
    .string()
    .regex(/^[A-Za-z_]+(\/[A-Za-z0-9_+-]+){0,2}$/)
    .optional()
    .catch(undefined),
  /**
   * The most this test may spend on the model (USD). Past it the test stops, so no test costs more
   * than its budget.
   */
  modelBudgetUsd: z.number().positive().optional(),
  /** The repo opted out of training data: the worker collects no training trace for this test. */
  trainingOptOut: z.boolean().optional(),
  /**
   * A running environment of the PR's target branch (base, usually main): the base branch's preview.
   * If a failed test's problem was reproduced on the PR's preview, the same steps are replayed here
   * without asking the model; if the problem shows up here too, it existed before the PR
   * (RunResult.baseline). Steps may create records, so don't pass a production address. Ignored if invalid.
   */
  baselineUrl: z.string().url().optional().catch(undefined),
});
export type RunJob = z.infer<typeof RunJob>;

/**
 * worker -> api: total token usage of the model calls made during a test.
 * The worker only sums raw numbers; the USD cost is computed in the api from the price table.
 */
export const Usage = z.object({
  model: z.string(),
  modelCalls: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cacheReadTokens: z.number().int().nonnegative(),
  cacheWriteTokens: z.number().int().nonnegative(),
});
export type Usage = z.infer<typeof Usage>;

/** A single step the agent took. */
export const StepResult = z.object({
  index: z.number().int(),
  /** Tool name: goto, click, fill, get_test_card, finish... */
  action: z.string(),
  /** Tool arguments (sensitive fields such as card numbers, passwords and OTPs masked). */
  input: z.record(z.string(), z.unknown()).optional(),
  detail: z.string(),
  ok: z.boolean(),
  startedAt: z.string().datetime().optional(),
  durationMs: z.number().int().nonnegative().optional(),
  screenshotKey: z.string().optional(),
  /** The page path when the step ended (no origin, no query), e.g. /cart */
  page: z.string().max(200).optional(),
  /** @deprecated Use `screenshotKey`; kept for backward compatibility. */
  screenshotPath: z.string().optional(),
});
export type StepResult = z.infer<typeof StepResult>;

/**
 * worker -> api -> web: live step events flowing through BullMQ `job.updateProgress()`.
 * The api listens with `QueueEvents` and forwards them to the UI over SSE.
 */
export const RunEvent = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("step_started"),
    index: z.number().int(),
    action: z.string(),
  }),
  z.object({
    type: z.literal("step_finished"),
    step: StepResult,
  }),
]);
export type RunEvent = z.infer<typeof RunEvent>;

/**
 * worker -> api: project context discovered during the test (with sensitive data removed).
 * The api uses it to update the project context in the database.
 */
/** A fact backed by a quote seen on a page (worker/src/agent/grounding.ts). */
export const GroundedFact = z.object({
  /** rule: a rule written on the site (discount, tax, shipping, limit); fact: anything else */
  kind: z.enum(["fact", "rule"]).optional(),
  text: z.string().trim().min(1).max(500),
  quote: z.string().trim().min(1).max(300),
  /** The page path (no origin) */
  url: z.string().max(200),
  step: z.number().int().nonnegative(),
});
export type GroundedFact = z.infer<typeof GroundedFact>;

export const DiscoveredProjectContext = z.object({
  summary: z.string().trim().max(2000).optional(),
  /** Texts of facts with a verified source (same order as groundedFacts) */
  facts: z.array(z.string().trim().min(1).max(500)).max(30),
  /** Facts with their sources. Older workers don't send this; then only facts arrive. */
  groundedFacts: z.array(GroundedFact).max(30).optional(),
  /** Facts dropped because their quote wasn't found on the page */
  droppedFacts: z.number().int().nonnegative().optional(),
  /** Pages seen in the test (app map) */
  pages: z.array(MappedPage).max(30).optional(),
  suggestedFlows: z.array(z.string().trim().min(1).max(200)).max(20).optional(),
  paymentProviders: z.array(z.string().trim().min(1).max(60)).max(10).optional(),
});
export type DiscoveredProjectContext = z.infer<typeof DiscoveredProjectContext>;

export const TrainingTurnKind = z.enum([
  "model_step",
  "finish",
  "finish_challenge",
  "skipped_duplicate_check",
  "step_cache",
  "terminal",
]);
export type TrainingTurnKind = z.infer<typeof TrainingTurnKind>;

export const TrainingTurnUsage = z.object({
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cacheReadTokens: z.number().int().nonnegative(),
  cacheWriteTokens: z.number().int().nonnegative(),
});
export type TrainingTurnUsage = z.infer<typeof TrainingTurnUsage>;

/**
 * HTTP 429 (rate limit) from the tested site's own origin (worker: browser/rate-limit.ts).
 * No query string is kept. `retryAfterMs`: the site's Retry-After header (empty if none).
 */
export const RateLimitHit = z.object({
  method: z.string().max(16),
  path: z.string().max(300),
  retryAfterMs: z.number().int().nonnegative().optional(),
});
export type RateLimitHit = z.infer<typeof RateLimitHit>;

/** 429s seen in one observation and how long the worker waited without asking the model. */
export const RateLimitSighting = z.object({
  hits: z.array(RateLimitHit).max(10),
  waitedMs: z.number().int().nonnegative(),
});
export type RateLimitSighting = z.infer<typeof RateLimitSighting>;

/**
 * The site signed the test account out mid-test (worker: browser/session-drop.ts): the agent landed
 * on the sign-in page without signing out. `step`: steps so far. `relogin`: the worker's automatic
 * sign-in (once per test; later ones are "skipped").
 */
export const SessionDrop = z.object({
  step: z.number().int().nonnegative(),
  path: z.string().max(300),
  account: z.string().max(80),
  relogin: z.enum(["succeeded", "failed", "skipped"]),
});
export type SessionDrop = z.infer<typeof SessionDrop>;

/**
 * The worker typed a code generated from the test account's authenticator key on a two-step
 * verification screen (worker: browser/totp.ts). Neither key nor code is recorded. `result`: whether
 * the screen was passed after sending the code.
 */
export const TotpEntry = z.object({
  step: z.number().int().nonnegative(),
  path: z.string().max(300),
  account: z.string().max(80),
  result: z.enum(["succeeded", "failed"]),
});
export type TotpEntry = z.infer<typeof TotpEntry>;

/**
 * Step cache outcome for this test (worker: cache/step-cache.ts, agent/replay.ts).
 * - hit: every recorded step was replayed; partial: some were, then the model took over;
 *   miss: none were.
 * - reason: why miss / partial. no_entry: no record; unconfirmed: the record isn't yet confirmed
 *   by two successful tests in a row; page_changed: not on the page where the step was recorded;
 *   target_missing: the target control isn't on the page; step_failed: a replayed step failed;
 *   sensitive_step: stopped at a sensitive step; step_limit: step limit.
 * - estimatedSavedTokens: replayed steps × average tokens per model call in this test.
 */
export const StepCacheReport = z.object({
  status: z.enum(["hit", "partial", "miss"]),
  reason: z
    .enum([
      "no_entry",
      "unconfirmed",
      "page_changed",
      "target_missing",
      "step_failed",
      "sensitive_step",
      "step_limit",
    ])
    .optional(),
  /** Consecutive consistent successful tests of the record (if there is one). */
  passes: z.number().int().nonnegative().optional(),
  cachedSteps: z.number().int().nonnegative(),
  replayedSteps: z.number().int().nonnegative(),
  estimatedSavedTokens: z.number().int().nonnegative().optional(),
});
export type StepCacheReport = z.infer<typeof StepCacheReport>;

/**
 * A page problem not visible on screen: an uncaught error in the tested site's own JavaScript or
 * a server error (HTTP 5xx) from its own origin. The worker collects them and shows them to the agent.
 */
export const PageProblem = z.object({
  kind: z.enum(["js_error", "server_error"]),
  /** Short description shown to the model (query string removed). */
  message: z.string().max(500),
  method: z.string().max(16).optional(),
  path: z.string().max(500).optional(),
  status: z.number().int().optional(),
});
export type PageProblem = z.infer<typeof PageProblem>;

/**
 * Duplicate submission: the same mutating request (same method, path and body) to the tested
 * site's own origin went out more than once at the same time from one action (e.g. a click
 * handler bound twice). Users may see it as a double order or a double payment.
 */
export const DuplicateRequest = z.object({
  method: z.string().max(16),
  /** Path without query. */
  path: z.string().max(500),
  /** Copies sent at the same time (at least 2). */
  count: z.number().int().min(2),
});
export type DuplicateRequest = z.infer<typeof DuplicateRequest>;

/**
 * Double-click probe (DOUBLE_SUBMIT_PROBE_ENABLED): when the model says passed=true, the flow is
 * replayed in a clean browser up to the final submit click and that button is double-clicked.
 * - duplicated: the request went out twice (the button doesn't lock)
 * - guarded: it went out once
 * - inconclusive: denenemedi
 */
export const DoubleSubmitProbe = z.object({
  status: z.enum(["duplicated", "guarded", "inconclusive"]),
  reason: z.enum(["action_failed", "live_payment", "timeout", "error"]).optional(),
  /** The double-clicked button (role + name, masked). */
  target: z.object({ role: z.string().max(40), name: z.string().max(200) }).optional(),
  /** duplicated: the duplicated request. */
  request: DuplicateRequest.optional(),
  durationMs: z.number().int().nonnegative(),
});
export type DoubleSubmitProbe = z.infer<typeof DoubleSubmitProbe>;

/**
 * Accessibility finding: a control on the tested page without an accessible name (button,
 * link, form field). Screen readers only read it as "button"; voice control and automation can't
 * find it either. Taken from the accessibility tree (the view the model sees).
 */
export const AccessibilityFinding = z.object({
  kind: z.literal("unnamed_control"),
  /** The page's path without query. */
  path: z.string().max(500),
  /** ARIA role (button, link, textbox...). */
  role: z.string().max(40),
  /** Unnamed controls on the page. */
  count: z.number().int().min(1),
  /** Short description shown to the model (English). */
  message: z.string().max(500),
});
export type AccessibilityFinding = z.infer<typeof AccessibilityFinding>;

/**
 * WCAG violation (worker: browser/wcag-audit.ts, axe-core): one rule on one page. Only WCAG 2.x
 * A / AA rules with serious / critical impact. Report only: doesn't change the result.
 */
export const WcagFinding = z.object({
  /** axe rule id (color-contrast, label, button-name...). */
  rule: z.string().max(80),
  impact: z.enum(["serious", "critical"]),
  /** Short rule description (English, from axe). */
  help: z.string().max(300),
  helpUrl: z.string().max(300).optional(),
  /** WCAG tags (wcag2aa, wcag143...). */
  wcag: z.array(z.string().max(20)).max(6),
  /** The page's path without query. */
  path: z.string().max(300),
  /** Violating elements on the page. */
  count: z.number().int().min(1),
  /** CSS selectors of the first few elements (masked). */
  targets: z.array(z.string().max(200)).max(3),
});
export type WcagFinding = z.infer<typeof WcagFinding>;

/** The test's WCAG audit: pages audited and findings (empty array if none). */
export const WcagAudit = z.object({
  pages: z.number().int().nonnegative(),
  findings: z.array(WcagFinding).max(30),
});
export type WcagAudit = z.infer<typeof WcagAudit>;

/**
 * Broken data: a value the user sees that the software printed by mistake ("NaN TL",
 * "Hello undefined"). Only measured; the model and the customer don't see it (a quality signal).
 */
export const BrokenDataKind = z.enum([
  "number",
  "empty",
  "object",
  "invalid_date",
  "template",
  "encoding",
]);
export type BrokenDataKind = z.infer<typeof BrokenDataKind>;

export const BrokenDataFinding = z.object({
  kind: BrokenDataKind,
  /** The broken value with its surrounding text (masked, shortened). */
  text: z.string().max(80),
  /** The page's path without query. */
  path: z.string().max(500),
  /** Steps taken in the test when it was first seen. */
  step: z.number().int().nonnegative(),
});
export type BrokenDataFinding = z.infer<typeof BrokenDataFinding>;

/**
 * A visual problem measured in the browser: the page overflowing sideways on mobile, or text that
 * can't be told from its background or is covered by another element. The agent also sees these
 * in its view ("Layout:", "Visibility:"); it's reminded once at finish, and they stay in the
 * training trace as a reward/quality signal.
 */
export const VisualFinding = z.object({
  kind: z.enum(["layout_overflow", "low_contrast", "covered_text", "broken_image"]),
  /** The path (without query) of the page where it was seen. */
  path: z.string().max(500),
  /** Short description shown to the model (English). */
  message: z.string().max(500),
  /** low_contrast / covered_text: the text itself (shortened). */
  text: z.string().max(200).optional(),
  /** low_contrast: contrast ratio between the text and its background. */
  contrast: z.number().optional(),
  /** layout_overflow: page and screen width (px). */
  contentWidth: z.number().int().optional(),
  screenWidth: z.number().int().optional(),
});
export type VisualFinding = z.infer<typeof VisualFinding>;

/**
 * When the agent's action on a control (link, button) fails, the reason the worker measured in the
 * browser: the control exists but is hidden, covered by another element, outside the viewport and
 * not scrollable, or disabled. A control that isn't on the page at all (the model may have
 * misnamed it) isn't a finding. The model doesn't see this; it's evidence in repros and a signal in
 * training traces (e.g. a "Checkout" link hidden on phones).
 */
export const ControlFinding = z.object({
  /** Step number of the action. */
  step: z.number().int().nonnegative(),
  /** The failed action (click, hover). */
  action: z.string().max(40),
  role: z.string().max(40),
  /** The control's name (masked). */
  name: z.string().max(200),
  /** The path (without query) of the page where the action happened. */
  path: z.string().max(500),
  reason: z.enum(["hidden", "covered", "outside_viewport", "disabled"]),
  /** Short detail (English, masked): "display: none", "covered by <div class=\"toast\">". */
  detail: z.string().max(200).optional(),
});
export type ControlFinding = z.infer<typeof ControlFinding>;

/**
 * Irreversible action types (worker: agent/destructive.ts). The agent can't do them unless the
 * instructions ask for it; blocked ones are marked with this type in the training trace.
 */
export const DestructiveCategory = z.enum(["delete_account", "delete_data", "cancel_subscription"]);
export type DestructiveCategory = z.infer<typeof DestructiveCategory>;

/**
 * Something that happens in the browser after an agent action (or a timer) and isn't visible in
 * the page view: an alert/confirm/prompt dialog and how it was answered, a tab opened or closed.
 * The worker shows it to the agent as text and writes it structured into the training trace.
 */
export const BrowserEvent = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("dialog"),
    dialogType: z.enum(["alert", "confirm", "prompt", "beforeunload"]),
    /** The site's text in the dialog (trimmed, masked). */
    message: z.string().max(500),
    action: z.enum(["accepted", "dismissed"]),
    /** The dialog confirmed an irreversible action; dismissed regardless of what the agent wanted. */
    blockedDestructive: DestructiveCategory.optional(),
    /**
     * The dialog confirmed a mass message (to all users/subscribers) and was dismissed. A separate
     * field rather than a new enum value, so an api that doesn't know the value doesn't reject the trace.
     */
    blockedMassMessage: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal("tab_opened"),
    tab: z.number().int().nonnegative(),
    url: z.string().max(500),
  }),
  z.object({
    kind: z.literal("tab_closed"),
    /** If the closed tab was active, the tab switched to. */
    switchedTo: z.number().int().nonnegative().optional(),
    url: z.string().max(500),
  }),
]);
export type BrowserEvent = z.infer<typeof BrowserEvent>;

export const TrainingTraceTurn = z.object({
  turnIndex: z.number().int().nonnegative(),
  stepIndex: z.number().int().nonnegative().optional(),
  kind: TrainingTurnKind,
  startedAt: z.string().datetime(),
  durationMs: z.number().int().nonnegative(),
  /** The full page ARIA view shown to the model this turn (untrimmed, PII/secrets removed). */
  pageSnapshot: z.string(),
  /** Content blocks the model produced this turn (sensitive text/arguments masked). */
  assistantContent: z.array(z.record(z.string(), z.unknown())).optional(),
  decision: z
    .object({
      toolUseId: z.string().optional(),
      name: z.string(),
      input: z.record(z.string(), z.unknown()),
    })
    .optional(),
  toolResult: z
    .object({
      text: z.string(),
      isError: z.boolean(),
    })
    .optional(),
  usage: TrainingTurnUsage.optional(),
  /**
   * Problems that appeared on the page after this turn's action (shown to the model in the next
   * message), so errors not visible on screen aren't lost as a reward/quality signal.
   */
  pageProblems: z.array(PageProblem).optional(),
  /** Requests this turn's action sent more than once at the same time (shown to the model). */
  duplicateRequests: z.array(DuplicateRequest).optional(),
  /**
   * In page-diff mode, the change text sent to the model instead of the full page for this decision
   * (masked). When set, the model saw the page as the last full view plus changes; `pageSnapshot` is
   * still the full page at that moment. Training data tells the two modes apart by this field.
   */
  pageDiff: z.string().optional(),
  /** What happened in the browser after this turn's action (dialogs, tabs). */
  browserEvents: z.array(BrowserEvent).optional(),
  /**
   * The model's decision wasn't executed: it was an irreversible action the instructions didn't ask
   * for (worker: agent/destructive.ts). The decision is the model's, the tool result the worker's;
   * marked so it can be separated as safety data.
   */
  blockedDestructive: DestructiveCategory.optional(),
  /**
   * The model's decision wasn't executed: the same action had already been done twice from the same
   * page state (worker: agent/repeat-actions.ts). The tool result is the worker's; separated as loop data.
   */
  repeatedAction: z.boolean().optional(),
  /**
   * The model's decision wasn't executed: it would have messaged many real people (all users,
   * subscribers, a newsletter) and the instructions didn't ask for it (worker: browser/destructive.ts, `mass_message`).
   */
  blockedMassMessage: z.boolean().optional(),
  /**
   * Notes and live-mode warnings for a payment provider first seen on the page after this turn's
   * action (packs). Sent to the model before the page view; the worker's own text.
   */
  providerNotes: z.array(z.string()).optional(),
  /**
   * A CAPTCHA visible after this turn's action (worker: browser/captcha.ts). `blocking`: an image
   * puzzle or a bot-protection interstitial (the test stops there); otherwise a checkbox.
   */
  captcha: z.object({ kind: z.string(), blocking: z.boolean() }).optional(),
  /** Note sent to the model when a CAPTCHA is seen (after provider notes, before the page view). */
  captchaNote: z.string().optional(),
  /** After this turn's action the page is a "check your inbox" screen (worker: browser/email-wall.ts). */
  emailWall: z.boolean().optional(),
  /** Note sent to the model when an email wall is seen (after the CAPTCHA note, before the page view). */
  emailWallNote: z.string().optional(),
  /**
   * After this turn's action the page is an "enter the code we sent to your phone" / two-step
   * verification screen (worker: browser/sms-wall.ts).
   */
  smsWall: z.boolean().optional(),
  /** Note sent to the model when an SMS / 2FA wall is seen (after the email wall note). */
  smsWallNote: z.string().optional(),
  /**
   * 429s the site returned after this turn's action and how long the worker waited (worker:
   * browser/rate-limit.ts). The wait happens without asking the model.
   */
  rateLimit: RateLimitSighting.optional(),
  /** Note sent to the model on a 429 (after the email wall note, before the page view). */
  rateLimitNote: z.string().optional(),
  /** The site signing out after this turn's action, and the worker's sign-in. */
  sessionDrop: SessionDrop.optional(),
  /** Note sent to the model when the session drops (after the rate-limit note, before the page view). */
  sessionNote: z.string().optional(),
  /** The worker typing an authenticator code in this turn's observation (no key, no code). */
  totp: TotpEntry.optional(),
  /** Note sent to the model when a code is typed (after the session note, before the page view). */
  totpNote: z.string().optional(),
  /**
   * Messages that appeared in an alert / status / aria-live region during this turn's action and
   * disappeared before the page view was taken (masked; worker: browser/live-messages.ts). Recorded
   * even when the note is off: if the model didn't see them there's no `briefMessagesNote`.
   */
  briefMessages: z.array(z.string()).optional(),
  /** Note sent to the model when brief messages are seen (after the session note, before the page view). */
  briefMessagesNote: z.string().optional(),
  /**
   * The screenshot the model saw on a look step. The image itself isn't written to the trace (text
   * masking can't apply to images); its size, sha256 and the key of the masked image in the api.
   */
  screenshot: z
    .object({
      width: z.number().int().positive(),
      height: z.number().int().positive(),
      bytes: z.number().int().nonnegative(),
      sha256: z.string(),
      key: z.string().optional(),
    })
    .optional(),
});
export type TrainingTraceTurn = z.infer<typeof TrainingTraceTurn>;

/**
 * Reproducing a found problem: a failed test's steps are replayed in a clean browser without the
 * model (0 tokens) to see whether the evidence (failed checks, page errors) shows up again. It
 * doesn't change the result; it's a confidence and training signal.
 * - reproduced: all the evidence showed up again
 * - partial: some of it did
 * - not_reproduced: every step ran but none of the evidence showed up (flaky)
 * - inconclusive: no verdict (an action didn't replay, no evidence, timed out, error)
 */
export const RunReproduction = z.object({
  status: z.enum(["reproduced", "partial", "not_reproduced", "inconclusive"]),
  /** Why it's inconclusive. */
  reason: z.enum(["no_evidence", "action_failed", "sensitive_step", "timeout", "error"]).optional(),
  /** Failed checks that were replayed (with step numbers) and whether they failed again. */
  checks: z
    .array(
      z.object({
        step: z.number().int().nonnegative(),
        action: z.string().max(40),
        failedAgain: z.boolean(),
      }),
    )
    .max(50),
  /** Page errors in the test (JS errors, 5xx) and the ones seen again on replay. */
  pageProblems: z.object({
    original: z.number().int().nonnegative(),
    seenAgain: z.number().int().nonnegative(),
  }),
  /** Visual problems measured in the test (overflow, unreadable text, broken images) and the ones measured again on replay. */
  visualFindings: z
    .object({
      original: z.number().int().nonnegative(),
      seenAgain: z.number().int().nonnegative(),
    })
    .optional(),
  /**
   * Unusable controls in the test (ControlFinding: hidden, covered, off screen, disabled) and the
   * ones measured again at the same step for the same reason on replay.
   */
  controls: z
    .object({
      original: z.number().int().nonnegative(),
      seenAgain: z.number().int().nonnegative(),
    })
    .optional(),
  /** Steps replayed (up to where it stopped, if inconclusive). */
  replayedSteps: z.number().int().nonnegative(),
  durationMs: z.number().int().nonnegative(),
});
export type RunReproduction = z.infer<typeof RunReproduction>;

/**
 * Base environment comparison (worker/agent/baseline.ts): a problem reproduced on the PR's preview
 * is looked for with the same steps on RunJob.baselineUrl (the base branch's preview). It doesn't
 * change the result; the api may soften the PR result and comment accordingly.
 * - preexisting: all of the problem's evidence is on base too (it existed before the PR)
 * - introduced: none of it is on base (the PR introduced it)
 * - partial: some of it is on base too
 * - inconclusive: couldn't compare (reason)
 */
export const RunBaseline = z.object({
  status: z.enum(["preexisting", "introduced", "partial", "inconclusive"]),
  /**
   * Why it's inconclusive. unconfirmed: the problem couldn't be reproduced on the PR's preview (or
   * replay is off), so no comparison was made. same_origin: the base address is the preview's.
   * The others are the reason of the replay on base (RunReproduction.reason).
   */
  reason: z
    .enum([
      "unconfirmed",
      "same_origin",
      "no_evidence",
      "action_failed",
      "sensitive_step",
      "timeout",
      "error",
    ])
    .optional(),
  /** Details of the replay on base (numbers and fixed labels only). */
  replay: RunReproduction.optional(),
});
export type RunBaseline = z.infer<typeof RunBaseline>;
/** Evidence types a failed test relies on (worker/agent/finish-guard.ts). */
export const EVIDENCE_KINDS = [
  /** A check_amount / assert_text that failed and didn't pass later. */
  "failed_check",
  /** A check that failed while replaying from the step cache. */
  "cached_check",
  /** A JS error of the site or a 5xx from its own origin. */
  "page_error",
  /** A visual problem measured in the browser (overflow, unreadable text, broken image). */
  "visual_measured",
  /** A request a single action sent more than once at the same time. */
  "duplicate_request",
  /** The double-click probe sent the request twice. */
  "double_submit",
  /** An unusable control measured on a failed click (hidden, covered, ...). */
  "unusable_control",
] as const;

/**
 * The evidence behind a failed test. It doesn't change the result; the api may show an unproven
 * failure as a warning instead of red, and it's a quality signal in training traces.
 */
export const RunEvidence = z.object({
  kinds: z.array(z.enum(EVIDENCE_KINDS)).max(EVIDENCE_KINDS.length),
  /** No evidence: the failure rests only on the model's account (and any screenshot). */
  unproven: z.boolean(),
  /** The model was warned about passed=false without evidence and said passed=false again. */
  challenged: z.boolean(),
  /** The model looked at a screenshot during the test (an unproven failure may be a visual observation). */
  looked: z.boolean(),
});
export type RunEvidence = z.infer<typeof RunEvidence>;

/** A test's masked training trace, ready to export to a fine-tuning dataset. */
/**
 * How the test process crashed (worker, run-process.ts):
 * - heap_oom: the process ran out of JavaScript memory
 * - killed: the process was killed from outside (usually the system's memory limit)
 * - overdue: it ran past the time limit and the worker stopped it
 * - exit: it exited for another reason
 */
/**
 * An incomplete test: the flow stopped at a verification Detectline can't pass (CAPTCHA, email
 * confirmation) with no problem found so far. It isn't the site's fault (not failed). When the api
 * sees this field it records the test as `incomplete`.
 */
export const RunIncomplete = z.object({
  /** Known values: "captcha", "email_verification", "sms_code", "rate_limited". More may be added. */
  reason: z.string().max(40),
  /** The path of the page where the flow stopped. */
  path: z.string().max(300),
  /** Detail, e.g. the CAPTCHA type (recaptcha, hcaptcha, turnstile, cloudflare). */
  kind: z.string().max(40).optional(),
});
export type RunIncomplete = z.infer<typeof RunIncomplete>;

export const RunCrashKind = z.enum(["heap_oom", "killed", "overdue", "exit"]);
export type RunCrashKind = z.infer<typeof RunCrashKind>;

export const RunCrash = z.object({
  kind: RunCrashKind,
  exitCode: z.number().int().optional(),
  signal: z.string().max(20).optional(),
  /** Steps completed before the crash. */
  afterSteps: z.number().int().nonnegative(),
});
export type RunCrash = z.infer<typeof RunCrash>;

export const RunTrainingTrace = z.object({
  schemaVersion: z.literal(1),
  runId: z.string().uuid(),
  capturedAt: z.string().datetime(),
  model: z.string(),
  systemPromptVersion: z.string().min(1),
  toolSchemaVersion: z.string().min(1),
  /**
   * The full system prompt the model saw in this test. A version hash alone can't give the text
   * back, so the trace stays self-contained enough to build an SFT example.
   */
  systemPrompt: z.string().optional(),
  /** Tool definitions given to the model (`name`, `description`, `input_schema`). */
  toolDefinitions: z.array(z.record(z.string(), z.unknown())).optional(),
  baseUrl: z.string(),
  flow: Flow,
  /** The prompt-cached static context block in the first user message (PR + project context + instructions + packs). */
  initialStaticContext: z.string(),
  projectContextIncluded: z.boolean(),
  githubRepo: z.string().optional(),
  /** The test's device; kept apart because the agent behaves differently on mobile and desktop. */
  device: RunDevice.optional(),
  /**
   * Whether page-diff mode was on in this test (PAGE_DIFF_ENABLED or the PAGE_DIFF_SHARE canary),
   * so a test with the mode on but no diffs sent can still be told apart.
   */
  pageDiffMode: z.boolean().optional(),
  /** The browser's language and time zone (when not the default; also in the prompt). */
  locale: z.string().max(35).optional(),
  timezoneId: z.string().max(64).optional(),
  /**
   * Changed files shown to the model (structured; the same list is in `initialStaticContext` as
   * text). For matching "diff → tested flow".
   */
  changedFiles: z.array(ChangedFile).optional(),
  /** Total changed files in the PR (larger if the list was shortened). */
  changedFilesTotal: z.number().int().nonnegative().optional(),
  /** Page problems on the first load, before the first model turn. */
  initialPageProblems: z.array(PageProblem).optional(),
  /** Browser events on the first load, before the first model turn. */
  initialBrowserEvents: z.array(BrowserEvent).optional(),
  /** Requests sent more than once at the same time on the first load. */
  initialDuplicateRequests: z.array(DuplicateRequest).optional(),
  /** A CAPTCHA on the landing page (worker: browser/captcha.ts). */
  initialCaptcha: z.object({ kind: z.string(), blocking: z.boolean() }).optional(),
  /** The note sent to the model in the first message for a CAPTCHA on the landing page. */
  initialCaptchaNote: z.string().optional(),
  /** An email wall on the landing page (worker: browser/email-wall.ts). */
  initialEmailWall: z.boolean().optional(),
  /** The note sent to the model in the first message for an email wall on the landing page. */
  initialEmailWallNote: z.string().optional(),
  /** An SMS / 2FA code wall on the landing page (worker: browser/sms-wall.ts). */
  initialSmsWall: z.boolean().optional(),
  /** The note sent to the model in the first message for an SMS / 2FA wall on the landing page. */
  initialSmsWallNote: z.string().optional(),
  /** 429s the site returned while the landing page loaded and the wait (browser/rate-limit.ts). */
  initialRateLimit: RateLimitSighting.optional(),
  /** The note sent to the model in the first message for a 429 on landing. */
  initialRateLimitNote: z.string().optional(),
  /** Visual problems measured during the test (reminded once at finish). */
  visualFindings: z.array(VisualFinding).optional(),
  /** Unusable controls measured on failed actions (the model doesn't see them; a signal). */
  controlFindings: z.array(ControlFinding).optional(),
  /** Accessibility findings on tested pages (reminded once at finish). */
  accessibilityFindings: z.array(AccessibilityFinding).optional(),
  /** WCAG audit (axe-core; the model doesn't see it, a signal). */
  wcagAudit: WcagAudit.optional(),
  /** Broken data seen on pages (the model doesn't see it; a signal). Written even if empty when measured. */
  brokenData: z.array(BrokenDataFinding).max(20).optional(),
  turns: z.array(TrainingTraceTurn),
  outcome: z.object({
    status: z.enum(["passed", "failed", "error", "cancelled"]),
    summary: z.string(),
    durationMs: z.number().int().nonnegative().optional(),
    stepCount: z.number().int().nonnegative(),
    hadSensitiveInputs: z.boolean(),
    redactionCount: z.number().int().nonnegative(),
    /**
     * The test process crashed: the trace was completed from the parent process's copy (the last
     * turn, visual and accessibility findings may be missing). Explains why the test stopped midway.
     */
    crash: RunCrash.optional(),
    /** The test is incomplete (RunIncomplete); `status` is then "error". */
    incomplete: RunIncomplete.optional(),
    /** Sessions that dropped mid-test (browser/session-drop.ts). */
    sessionDrops: z.array(SessionDrop).max(10).optional(),
    /** Step cache outcome (when the cache is on). */
    stepCache: StepCacheReport.optional(),
  }),
  usage: Usage.optional(),
  discoveredContext: DiscoveredProjectContext.optional(),
  /** Reproduction result of a failed test (reward / quality signal). */
  reproduction: RunReproduction.optional(),
  /** Whether the problem is on the base environment too (reward / quality signal: did the PR introduce it). */
  baseline: RunBaseline.optional(),
  /** The evidence a failed test relies on (reward / quality signal: unproven failures). */
  evidence: RunEvidence.optional(),
  /** Result of the double-click probe (DOUBLE_SUBMIT_PROBE_ENABLED). */
  doubleSubmit: DoubleSubmitProbe.optional(),
});
export type RunTrainingTrace = z.infer<typeof RunTrainingTrace>;

/**
 * A test's verified outcome in the training dataset (derived from feedback in the api):
 * - confirmed_bug: the problem the test found is real (e.g. fixed later or confirmed by the team)
 * - false_alarm: the team said "not a bug"; the test never goes into training
 */
export const TrainingRunLabel = z.enum(["confirmed_bug", "false_alarm"]);
export type TrainingRunLabel = z.infer<typeof TrainingRunLabel>;
/** Label file: `{ "<runId>": "confirmed_bug" | "false_alarm" }` */
export const TrainingRunLabels = z.record(z.string().uuid(), TrainingRunLabel);
export type TrainingRunLabels = z.infer<typeof TrainingRunLabels>;

const nonNegInt = () => z.number().int().nonnegative();
const nonNegMs = () => z.number().nonnegative();

/**
 * Performance of a page's first load (worker, browser/performance.ts). Not shown to the model;
 * goes to the report. Comparison (regressions against earlier tests) is the api's job.
 *
 * Byte and request counts are stable (nearly the same on every measurement); timings (LCP, TBT,
 * TTFB) vary with server and machine load, so choose thresholds accordingly.
 */
export const PagePerformance = z.object({
  /** Path without query, e.g. /product/42 */
  path: z.string().max(200),
  /** HTTP status of the document. */
  status: nonNegInt().optional(),
  /** Completed requests (including the document). */
  requests: nonNegInt(),
  /** Downloaded bytes (compressed body) by type; thirdParty is the total from other origins. */
  bytes: z.object({
    total: nonNegInt(),
    document: nonNegInt(),
    script: nonNegInt(),
    stylesheet: nonNegInt(),
    image: nonNegInt(),
    font: nonNegInt(),
    other: nonNegInt(),
    thirdParty: nonNegInt(),
  }),
  /** The largest files (no query; only the path for the site's own files). */
  largest: z
    .array(z.object({ url: z.string().max(300), type: z.string().max(20), bytes: nonNegInt() }))
    .max(5),
  ttfbMs: nonNegMs().optional(),
  domContentLoadedMs: nonNegMs().optional(),
  loadMs: nonNegMs().optional(),
  fcpMs: nonNegMs().optional(),
  lcpMs: nonNegMs().optional(),
  /** Cumulative Layout Shift (worst session window). */
  cls: z.number().nonnegative().optional(),
  /** Sum of the parts of long tasks above 50 ms (approximates Total Blocking Time). */
  tbtMs: nonNegMs().optional(),
  /**
   * The agent's first click / key on the page (ms from load). LCP stops at the first input: if this
   * is small, LCP may have been cut short and shouldn't be compared.
   */
  firstInputMs: nonNegMs().optional(),
});
export type PagePerformance = z.infer<typeof PagePerformance>;

/** api: a page measurement that got worse than earlier tests (a warning only, doesn't change the result). */
export const PerfWarning = z.object({
  path: z.string().max(200),
  kind: z.enum(["weight", "script", "cls", "lcp", "tbt"]),
  message: z.string().max(300),
});
export type PerfWarning = z.infer<typeof PerfWarning>;

/** worker -> api: the result sent when a test ends. */
/**
 * A snapshot of a page first opened in the test (for visual comparison): the masked screenshot's
 * key and the grid fingerprint (visual.ts).
 */
export const PageSnapshot = z.object({
  path: z.string().max(200),
  step: z.number().int().nonnegative(),
  key: z.string().max(120),
  fingerprint: z.string().max(2000),
});
export type PageSnapshot = z.infer<typeof PageSnapshot>;

/** A page that changed visually since the last successful test (computed by the api, for information). */
export const VisualChange = z.object({
  path: z.string(),
  /** Share of the changed area (0–1) */
  changed: z.number(),
  key: z.string(),
  baselineRunId: z.string(),
  baselineKey: z.string(),
  baselineAt: z.string(),
});
export type VisualChange = z.infer<typeof VisualChange>;

export const RunResult = z.object({
  status: z.enum(["passed", "failed", "error", "cancelled"]),
  summary: z.string(),
  steps: z.array(StepResult),
  usage: Usage.optional(),
  durationMs: z.number().int().nonnegative().optional(),
  /** Project context discovered during the test. */
  discoveredContext: DiscoveredProjectContext.optional(),
  /**
   * The test is incomplete (RunIncomplete). The worker then sends `status: "error"`; an api that
   * doesn't know this field records a plain `error`, one that does records `incomplete`.
   */
  incomplete: RunIncomplete.optional(),
  /**
   * Moments the site signed the test account out mid-test, and the worker's automatic sign-in.
   * Also added to the summary as a sentence; the api may ignore it.
   */
  sessionDrops: z.array(SessionDrop).max(10).optional(),
  /** Step cache outcome: HIT / MISS, reason and estimated saved tokens (when the cache is on). */
  stepCache: StepCacheReport.optional(),
  /** Key/path of the fine-tuning trace sent to the api or a local folder. */
  trainingTraceKey: z.string().optional(),
  /** First-load measurements of visited pages (PERF_METRICS_ENABLED). */
  performance: z.array(PagePerformance).max(30).optional(),
  /**
   * The language the site declares (the first page's <html lang>, canonical). If the project has no
   * language set, the api opens later tests' browsers in this language.
   */
  siteLanguage: z
    .string()
    .regex(/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8}){0,3}$/)
    .optional()
    .catch(undefined),
  /** Unnamed controls on tested pages (masked); doesn't change the result, shown for information. */
  accessibility: z.array(AccessibilityFinding).max(5).optional(),
  /**
   * WCAG 2.x A / AA audit (axe-core): serious and critical violations, shown as a separate section.
   * Doesn't change the result. Missing if the audit is off or no page was audited.
   */
  wcagAudit: WcagAudit.optional(),
  /** Unusable controls measured on failed actions (masked; doesn't change the result). */
  controlFindings: z.array(ControlFinding).max(10).optional(),
  /** Snapshots of pages opened for the first time (visual comparison); ignored if malformed. */
  pageSnapshots: z.array(PageSnapshot).max(8).optional().catch(undefined),
  /** Reproduction result of the problem a failed test found (REPRO_CHECK_ENABLED). */
  reproduction: RunReproduction.optional(),
  /** Whether the problem is on the base environment (RunJob.baselineUrl) too (BASELINE_COMPARE_ENABLED). */
  baseline: RunBaseline.optional(),
  /**
   * The evidence a failed test relies on. unproven: no check or measurement shows the problem; it
   * rests only on the model's account (looked if it viewed a screenshot).
   */
  evidence: RunEvidence.optional(),
  /** Result of the double-click probe (DOUBLE_SUBMIT_PROBE_ENABLED). */
  doubleSubmit: DoubleSubmitProbe.optional(),
});
export type RunResult = z.infer<typeof RunResult>;

/** api -> web: a test as shown in the dashboard. */
export const Run = z.object({
  id: z.string().uuid(),
  flowName: z.string(),
  instructions: z.string(),
  baseUrl: z.string(),
  status: RunStatus,
  summary: z.string().nullable(),
  steps: z.array(StepResult).nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Run = z.infer<typeof Run>;
