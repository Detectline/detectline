/**
 * Types and formatting of dashboard data (also used in client components).
 */
import {
  DEVICE_LABEL,
  MODEL_LABEL,
  type MobileDevice,
  type PagePerformance,
  type PerfWarning,
  type AccessibilityFinding,
  type VisualChange,
  type RunReproduction,
  type ModelTier,
  type RunDevice,
} from "@detectline/shared";

export interface Installation {
  id: number;
  accountLogin: string;
  accountType: string;
  linkedAt: string | null;
  suspended: boolean;
}

export interface RunRow {
  id: string;
  status: "queued" | "running" | "passed" | "failed" | "incomplete" | "error" | "cancelled";
  trigger: string;
  triggeredBy: string | null;
  repoFullName: string | null;
  prNumber: number | null;
  headSha: string | null;
  flowName: string;
  device?: string;
  modelTier?: string;
  /** Anthropic API cost on the team's key (null while running) */
  costUsd: number | null;
  stepCount?: number;
  createdAt: string;
  finishedAt: string | null;
}

/** Name of a model other than Haiku ("Claude Opus 5.5"); null for Haiku. */
export const modelLabel = (tier: string | undefined | null): string | null =>
  tier && tier !== "haiku" ? (MODEL_LABEL[tier as ModelTier] ?? tier) : null;

/** The model's full name (including Haiku). */
export const modelName = (tier: string | undefined | null): string =>
  MODEL_LABEL[(tier || "haiku") as ModelTier] ?? tier ?? "Claude Haiku";

/** Label for phone tests; null on desktop. */
export const deviceLabel = (device: string | undefined | null): string | null =>
  device && device !== "desktop" ? (DEVICE_LABEL[device as RunDevice] ?? device) : null;

export const usd = (n: number) => `${n < 0 ? "−" : ""}$${Math.abs(n).toFixed(2)}`;

/** API cost: small amounts keep more digits ($0.004), others two ($1.20). */
export const costUsd = (n: number) =>
  n > 0 && n < 0.01 ? `$${n.toFixed(4).replace(/0+$/, "")}` : `$${n.toFixed(2)}`;

export const when = (iso: string) =>
  new Date(iso).toLocaleString("en-GB", {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "Europe/Istanbul",
  });

// ?github=<status> when coming back from GitHub
export const GITHUB_STATUS: Record<string, { tone: "ok" | "warn"; text: string }> = {
  linked: {
    tone: "ok",
    text: "GitHub is connected. Detectline will ask for approval on your next pull request.",
  },
  already: { tone: "ok", text: "This GitHub account is already connected." },
  taken: {
    tone: "warn",
    text: "This installation is connected to another Detectline team. Contact us if that's wrong.",
  },
  not_owner: {
    tone: "warn",
    text: "Only the team owner can connect GitHub. Ask the owner, or switch to a team you own.",
  },
  cancelled: { tone: "warn", text: "GitHub setup was cancelled." },
  verify_failed: { tone: "warn", text: "We couldn't verify your GitHub account. Try again." },
  no_access: {
    tone: "warn",
    text: "Your GitHub account can't access that installation. Ask an owner of the organization to connect it.",
  },
  not_configured: { tone: "warn", text: "Connecting GitHub isn't available yet." },
};

export interface SeriesPoint {
  date: string; // YYYY-MM-DD (Istanbul time)
  costUsd: number;
}

export interface Summary {
  series: SeriesPoint[];
  last30: { runs: number; failed: number; passed: number; spentUsd: number };
}

/** This month's usage, the limit and whether tests can run (/me/usage). */
export interface Usage {
  monthlyLimitUsd: number | null;
  spentThisMonthUsd: number;
  modelKey: boolean;
  runsBlocked: boolean;
}

export const RESULT: Record<RunRow["status"], { label: string; tone: string }> = {
  passed: { label: "Passed", tone: "pass" },
  failed: { label: "Bugs found", tone: "fail" },
  // Stopped at the site's verification screen (CAPTCHA, email confirmation): not a problem
  incomplete: { label: "Incomplete", tone: "muted" },
  error: { label: "Couldn't finish", tone: "muted" },
  cancelled: { label: "Cancelled", tone: "muted" },
  queued: { label: "Queued", tone: "live" },
  running: { label: "Running", tone: "live" },
};

export interface ActiveRun {
  id: string;
  status: "queued" | "running";
  repoFullName: string | null;
  prNumber: number | null;
  flowName: string;
  triggeredBy: string | null;
  createdAt: string;
  startedAt: string | null;
  step: { index: number; label: string } | null;
}

export interface Issue {
  runId: string;
  kind: "amount" | "text" | "reported";
  title: string;
  where: string;
  repoFullName: string | null;
  prNumber: number | null;
  at: string;
}

export interface Overview {
  stats: {
    runs: number;
    runsPrev: number;
    bugs: number;
    bugPullRequests: number;
    passRate: number | null;
    passRatePrev: number | null;
    avgDurationMs: number | null;
  };
  active: ActiveRun[];
  issues: Issue[];
}

export interface RunDetail {
  id: string;
  status: RunRow["status"];
  summary: string | null;
  repoFullName: string | null;
  prNumber: number | null;
  headSha: string | null;
  baseUrl: string;
  flowName: string;
  trigger: string;
  triggeredBy: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  durationMs: number | null;
  /** Anthropic API cost on the team's key; the estimate while running */
  costUsd: number | null;
  estimateUsd: number | null;
  issues: Issue[];
  steps: {
    index: number;
    action: string;
    label: string;
    ok: boolean;
    detail: string | null;
    durationMs: number | null;
    screenshot: string | null;
  }[];
  hasVideo?: boolean;
  device?: string;
  modelTier?: string;
  performance?: PagePerformance[];
  perfWarnings?: PerfWarning[];
  /** Whether a failed test's problem was retried in a clean browser. */
  reproduction?: RunReproduction | null;
  /** Unnamed controls on tested pages (info; doesn't change the result). */
  accessibility?: AccessibilityFinding[];
  /** Pages that look different from the last successful test (info; doesn't change the result). */
  visualChanges?: VisualChange[];
  live: { index: number; label: string } | null;
  /** Issue opened from this test */
  issue?: { url: string; key: string | null } | null;
  /** When the details were deleted after the team's retention period, if they were */
  contentPurgedAt?: string | null;
  /** The previous finished test of the same flow (comparison link) */
  previousRunId?: string | null;
  /** The project's issue tracker; null if none */
  issueTracker?: IssueTrackerView["tracker"] | null;
}

export const ISSUE_KIND: Record<Issue["kind"], string> = {
  amount: "Wrong amount",
  text: "Missing or wrong text",
  reported: "Reported by the agent",
};

/** 154000 -> "2m 34s" */
export function duration(ms: number | null): string {
  if (ms === null) return "–";
  if (ms < 1000) return "<1s";
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

export const prLabel = (repo: string | null, pr: number | null) =>
  repo && pr ? `${repo.split("/")[1] ?? repo} #${pr}` : null;

// ---------- Project notes (Projects page) ----------

export interface ProjectRepo {
  repoId: number;
  fullName: string;
  active: number;
  pending: number;
  lastLearnedAt: string | null;
}

export type NoteKind = "fact" | "rule" | "flow" | "provider";

export interface ProjectNote {
  id: string;
  kind: NoteKind;
  text: string;
  status: "active" | "pending";
  source: "agent" | "user";
  prNumber: number | null;
  seenInPrs: number[];
  sourceRunId: string | null;
  seenCount: number;
  /** Quotes from the page backing the agent's notes (the last 5 sightings) */
  evidence: {
    quote: string;
    url: string;
    step: number;
    runId: string;
    prNumber: number | null;
    at: string;
  }[];
  createdAt: string;
  lastSeenAt: string;
}

export interface AppPageView {
  id: string;
  path: string;
  title: string;
  buttons: string[];
  fields: string[];
  status: "active" | "pending";
  prNumber: number | null;
  seenCount: number;
  lastSeenAt: string;
  lastRunId: string | null;
}

export interface KnownBugView {
  id: string;
  check: string;
  target: string;
  page: string;
  description: string;
  status: "open" | "fixed" | "dismissed";
  prNumber: number | null;
  regressions: number;
  occurrences: number;
  firstRunId: string | null;
  lastRunId: string | null;
  fixedAt: string | null;
  lastSeenAt: string;
  /** Still failed on an independent retry of the last failing test */
  lastReproduced?: boolean;
  dismissedAt?: string | null;
  /** The problem was reproduced when it was called a false alarm */
  dismissedDespiteRepro?: boolean;
  /** Called a false alarm, but fixed when the code changed: the problem was real */
  dismissalOverturned?: boolean;
  /** How many tests still failed after it was called a false alarm */
  failedAfterDismissal?: number;
}

export interface FlakyCheckView {
  key: string;
  check: string;
  target: string;
  page: string;
  device: string;
  passed: number;
  failed: number;
  flips: number;
  lastRunId: string;
  lastFailedRunId: string | null;
  lastAt: string;
}

export interface ProjectDetail {
  repo: { id: number; fullName: string };
  notes: ProjectNote[];
  pages: AppPageView[];
  bugs: KnownBugView[];
  /** Checks that passed and failed in the last 30 days */
  flaky?: FlakyCheckView[];
}

// ---------- Preview access (Projects > repo) ----------

export interface TestAccountView {
  id: string;
  label: string;
  username: string;
  loginUrl: string | null;
  notes: string | null;
  updatedAt: string;
}

export type IssueTrackerView =
  | { tracker: "github" }
  | { tracker: "linear"; teamKey: string | null; keyLast4: string | null }
  | { tracker: "jira"; site: string | null; email: string | null; projectKey: string | null };

export const ISSUE_TRACKER_LABEL: Record<IssueTrackerView["tracker"], string> = {
  github: "GitHub Issues",
  linear: "Linear",
  jira: "Jira",
};

export interface PreviewAccess {
  secretsEnabled: boolean;
  vercelBypass: { last4: string | null } | null;
  /** Password-protected preview (HTTP Basic auth); the password never comes back */
  basicAuth?: { username: string } | null;
  /** Cloudflare Access service token; the secret never comes back */
  cloudflareAccess?: { clientId: string } | null;
  mobileDevice?: MobileDevice | null;
  modelTier?: ModelTier;
  trainingOptOut?: boolean;
  teamInstructions?: string[];
  browserLocale?: string | null;
  browserTimezone?: string | null;
  detectedLocale?: string | null;
  doubleSubmitProbe?: boolean;
  /** Language of PR comments and notifications */
  reportLanguage?: "en" | "tr";
  /** Token of the README badge link; null: off */
  badgeToken?: string | null;
  /** Auto-approve limit (USD); null: off */
  autoApproveMaxUsd?: number | null;
  /** Issue tracker; keys and tokens never come back */
  issueTracker?: IssueTrackerView | null;
  notifyEmail?: boolean;
  /** Approval requests also go to a Slack channel */
  slackApprovals?: boolean;
  slack?: { last4: string | null } | null;
  discord?: { last4: string | null } | null;
  teams?: { last4: string | null } | null;
  accounts: TestAccountView[];
}

export interface CoverageView {
  windowDays: number;
  pages: {
    path: string;
    title: string;
    lastTestedAt: string;
    tests: number;
    checks: number;
    openBugs: number;
    stale: boolean;
  }[];
  suggestedFlows: { id: string; text: string }[];
}

/** The same check in two tests (api: routes/insights.ts diffChecks). */
export interface CheckDiffView {
  check: string;
  target: string;
  page: string;
  before: { ok: boolean; detail: string } | null;
  after: { ok: boolean; detail: string } | null;
  change: "broke" | "fixed" | "new" | "gone" | "same";
}

export interface RunCompare {
  a: RunDetail;
  b: RunDetail;
  checks: CheckDiffView[];
}
