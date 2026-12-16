/**
 * Database tables.
 *
 * After a schema change: pnpm --filter @detectline/api db:push
 */
import {
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import type {
  AccessibilityFinding,
  PagePerformance,
  PerfWarning,
  RunDevice,
  RunReproduction,
  StepResult,
  VisualChange,
} from "@detectline/shared";
import { user } from "./auth-schema";

export const runs = pgTable(
  "runs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // The user who started the run (per-person limits use this). May be empty on old rows.
    // With teams the run belongs to the team: the team's runs stay even if the person deletes their account
    userId: text("user_id").references(() => user.id, { onDelete: "set null" }),
    // The team the run belongs to: every member sees it, and it counts toward the team's limits
    teamId: uuid("team_id").references(() => teams.id, { onDelete: "set null" }),
    flowName: text("flow_name").notNull(),
    instructions: text("instructions").notNull(),
    baseUrl: text("base_url").notNull(),
    status: text("status").notNull().default("queued"),
    summary: text("summary"),
    steps: jsonb("steps").$type<StepResult[]>(),
    // Paths of the files changed in the PR (for impact analysis; at most 300)
    changedFiles: jsonb("changed_files").$type<string[]>(),
    // Masked video of a run that found a problem or couldn't finish (file name in VIDEOS_DIR).
    // The video is deleted after 14 days and this field cleared (videos-cleanup.ts).
    videoKey: text("video_key"),
    // Issue opened from this test (issues/trackers.ts); opened at most once per test
    issueUrl: text("issue_url"),
    // Details were deleted when the team's retention period ran out (runs/retention.ts)
    contentPurgedAt: timestamp("content_purged_at", { withTimezone: true }),
    // The API key it was started with, if any (the key's monthly limit is computed from this)
    apiKeyId: uuid("api_key_id"),
    issueKey: text("issue_key"),
    // Device the run used (desktop | galaxy_s24 | pixel_10_pro | iphone_17_pro)
    device: text("device").notNull().default("desktop"),
    // The run's model (haiku | sonnet | opus): step cost depends on it
    modelTier: text("model_tier").notNull().default("haiku"),
    // Page metrics that got worse than in previous tests (runs/perf.ts); shown as a warning in the
    // PR comment and on the test page, doesn't change the result
    perfWarnings: jsonb("perf_warnings").$type<PerfWarning[]>(),
    // Whether a failed run's problem reproduced in a clean browser (worker/agent/reproduce.ts);
    // doesn't change the result, shown as confidence info in the PR comment and on the test page
    reproduction: jsonb("reproduction").$type<RunReproduction>(),
    // Unlabeled controls on the tested pages (measured by the worker); doesn't change the result
    accessibility: jsonb("accessibility").$type<AccessibilityFinding[]>(),
    // Pages that changed visually since the previous passing run (runs/visual.ts); informational
    visualChanges: jsonb("visual_changes").$type<VisualChange[]>(),
    // Runs triggered from GitHub. Empty for runs started another way (schedule, API, demo).
    // No foreign key, so run history stays even if the installation or repository is deleted.
    trigger: text("trigger").notNull().default("manual"), // manual | auto | comment | schedule | api
    // The scheduled test, if this run came from one (runs/schedules.ts)
    scheduledTestId: uuid("scheduled_test_id"),
    triggeredBy: text("triggered_by"), // GitHub user who approved (login)
    // The approver's numeric GitHub id and (if linked) Detectline user
    triggeredByGithubId: bigint("triggered_by_github_id", { mode: "number" }),
    triggeredByUserId: text("triggered_by_user_id").references(() => user.id, {
      onDelete: "set null",
    }),
    installationId: bigint("installation_id", { mode: "number" }),
    repoId: bigint("repo_id", { mode: "number" }),
    repoFullName: text("repo_full_name"), // owner/name
    prNumber: integer("pr_number"),
    headSha: text("head_sha"),
    // The "Detectline" check run showing the run's result
    checkRunId: bigint("check_run_id", { mode: "number" }),
    // Lifecycle: startedAt is set when the worker says "started", finishedAt when the result arrives.
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    durationMs: integer("duration_ms"),
    // Model usage and cost (from the worker's UsageMeter; prices in @detectline/shared models)
    model: text("model"),
    modelCalls: integer("model_calls"),
    inputTokens: integer("input_tokens"),
    outputTokens: integer("output_tokens"),
    cacheReadTokens: integer("cache_read_tokens"),
    cacheWriteTokens: integer("cache_write_tokens"),
    // Anthropic API cost on the team's key, in USD (6 decimals). Empty for unknown model prices.
    costUsd: numeric("cost_usd", { precision: 12, scale: 6, mode: "number" }),
    // The estimate when the test started (costs.ts): counts against monthly limits while it runs
    reservedUsd: numeric("reserved_usd", { precision: 12, scale: 6, mode: "number" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index("runs_user_id_idx").on(t.userId),
    index("runs_team_id_idx").on(t.teamId, t.createdAt),
    index("runs_created_at_idx").on(t.createdAt),
    // Used by the stuck-run sweeper
    index("runs_status_started_at_idx").on(t.status, t.startedAt),
    // A commit's runs (check run and PR comment updates)
    index("runs_repo_sha_idx").on(t.repoId, t.headSha),
  ],
);

// Teams: installations and runs belong to a team. Every user has at least one team
// (a single-member team is created at sign-up and on migration; teams/context.ts).
export const teams = pgTable(
  "teams",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    // Personal account: each user's own space (projects and API keys are theirs alone).
    // Created at sign-up; members can't be added, it can't be deleted, its name is the user's name (teams/context.ts).
    // Teams (personal=false) are spaces with members that the user creates later.
    personal: boolean("personal").notNull().default(false),
    // What happens when someone outside the team (but with write access to the repository)
    // approves a test (teams/approval-gate.ts): anyone | request | members. The column default
    // keeps the original behavior (anyone) for existing teams. New teams are created with "request" in code.
    approvalPolicy: text("approval_policy").notNull().default("anyone"),
    // Whether members must use two-step verification (teams/context.ts: members without it can't
    // access the team's data; GitHub-only accounts without a password rely on GitHub's own verification)
    requireTwoFactor: boolean("require_two_factor").notNull().default(false),
    // Last month's summary sent to the owner on the 1st (digest.ts); the owner can turn it off on the Team page
    monthlyDigest: boolean("monthly_digest").notNull().default(true),
    // The team's own Anthropic API key (encrypted with SECRETS_KEY, context "anthropic_key:<team id>").
    // Tests run on this key; the hint (last 4 characters) is what the settings page shows.
    anthropicKeyEnc: text("anthropic_key_enc"),
    anthropicKeyHint: text("anthropic_key_hint"),
    anthropicKeySetAt: timestamp("anthropic_key_set_at", { withTimezone: true }),
    // Tests paused by an admin (teams/run-block.ts). While set, no new test starts;
    // unblock from the admin panel or with scripts/unblock-team.ts.
    runsBlockedAt: timestamp("runs_blocked_at", { withTimezone: true }),
    runsBlockedReason: text("runs_blocked_reason"),
    // Last unblock
    runsUnblockedAt: timestamp("runs_unblocked_at", { withTimezone: true }),
    // How long test details are kept (days): 30 | 90 | 365; empty = forever (runs/retention.ts).
    // When it runs out, screenshots, video, trace and steps are deleted; the run row and its cost stay
    retentionDays: integer("retention_days"),
    // The team's monthly spending limit (USD): all tests started this month can't exceed it;
    // empty = no limit (teams/spend-limits.ts). Separate from member limits; both apply.
    monthlyLimitUsd: numeric("monthly_limit_usd", { precision: 12, scale: 2, mode: "number" }),
    // Short description shown on the team page and in the menu (at most 280 characters)
    description: text("description"),
    // Logo: PNG, JPEG or WebP, base64 (teams/logo.ts). The version comes from logo_updated_at
    logo: text("logo"),
    logoType: text("logo_type"),
    logoUpdatedAt: timestamp("logo_updated_at", { withTimezone: true }),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  // One personal account per user
  (t) => [
    uniqueIndex("teams_personal_owner_idx")
      .on(t.createdBy)
      .where(sql`${t.personal}`),
  ],
);

// Team membership. Roles: owner (one), moderator, member (teams/roles.ts).
export const teamMembers = pgTable(
  "team_members",
  {
    teamId: uuid("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    role: text("role").notNull(),
    // Monthly spending limit (USD): tests this person approves this month can't exceed it;
    // empty = no limit. The owner has no limit (teams/spend-limits.ts).
    monthlyLimitUsd: numeric("monthly_limit_usd", { precision: 12, scale: 6, mode: "number" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.teamId, t.userId] }),
    index("team_members_user_idx").on(t.userId),
  ],
);

// Team invitations: sent by email, single-use, and accepted only with the invited email.
// The token itself isn't stored, only its SHA-256 (teams/invitations.ts).
export const teamInvitations = pgTable(
  "team_invitations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    teamId: uuid("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    email: text("email").notNull(), // lowercase
    role: text("role").notNull(), // moderator | member
    tokenHash: text("token_hash").notNull(),
    invitedBy: text("invited_by").references(() => user.id, { onDelete: "set null" }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    acceptedAt: timestamp("accepted_at", { withTimezone: true }),
    acceptedBy: text("accepted_by").references(() => user.id, { onDelete: "set null" }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex("team_invitations_token_idx").on(t.tokenHash),
    index("team_invitations_team_idx").on(t.teamId, t.createdAt),
  ],
);

// GitHub usernames (for display): numeric id -> last seen username. Identity is matched by the
// numeric id (Better Auth account: provider_id = 'github', account_id); usernames can change,
// so they're only displayed. Updated on linking and from webhooks.
export const githubLogins = pgTable("github_logins", {
  githubId: bigint("github_id", { mode: "number" }).primaryKey(),
  login: text("login").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

// Devices the account signed in from (auth/login-alerts.ts): a version-less User-Agent summary and
// the last IP. A sign-in from an unrecognized device (new browser and new IP) emails the user.
export const loginDevices = pgTable(
  "login_devices",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    fingerprint: text("fingerprint").notNull(),
    lastIp: text("last_ip"),
    firstSeenAt: timestamp("first_seen_at", { withTimezone: true }).defaultNow().notNull(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.fingerprint] })],
);

// The team's audit log (teams/audit.ts): who did what, when. Owners and moderators see it on the
// Team page. Entries stay even if the person deletes their account (name in actor_label).
export const teamAuditLog = pgTable(
  "team_audit_log",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    teamId: uuid("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    actorUserId: text("actor_user_id").references(() => user.id, { onDelete: "set null" }),
    // Name or email at the time; "@user" for actions from GitHub (when no account is linked)
    actorLabel: text("actor_label").notNull(),
    action: text("action").notNull(),
    // What it acted on: person, repository, PR (display text)
    target: text("target"),
    details: jsonb("details").$type<Record<string, unknown>>(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index("team_audit_log_team_idx").on(t.teamId, t.createdAt)],
);

// Scheduled tests on the live site (runs/schedules.ts): a flow runs on the live URL at an interval,
// on the team's Anthropic key; when a problem is found the project's notifications go out.
export const scheduledTests = pgTable(
  "scheduled_tests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    teamId: uuid("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    repoId: bigint("repo_id", { mode: "number" }).notNull(),
    repoFullName: text("repo_full_name").notNull(),
    name: text("name").notNull(),
    url: text("url").notNull(),
    instructions: text("instructions").notNull(),
    device: text("device").notNull().default("desktop"),
    intervalHours: integer("interval_hours").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    nextRunAt: timestamp("next_run_at", { withTimezone: true }).notNull(),
    lastRunId: uuid("last_run_id"),
    // passed | failed | error | no_key (no Anthropic key, didn't run) | limit (team's monthly limit reached)
    lastStatus: text("last_status"),
    lastRunAt: timestamp("last_run_at", { withTimezone: true }),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index("scheduled_tests_due_idx").on(t.enabled, t.nextRunAt),
    index("scheduled_tests_repo_idx").on(t.repoId),
  ],
);

// Baseline for visual comparison (runs/visual.ts): page fingerprints and screenshots from passing
// runs. The last 5 per repository, device and page are kept.
export const pageSnapshots = pgTable(
  "page_snapshots",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    repoId: bigint("repo_id", { mode: "number" }).notNull(),
    device: text("device").notNull(),
    path: text("path").notNull(),
    runId: uuid("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    prNumber: integer("pr_number"),
    screenshotKey: text("screenshot_key").notNull(),
    fingerprint: text("fingerprint").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index("page_snapshots_lookup_idx").on(t.repoId, t.device, t.path, t.createdAt)],
);

// Join requests: someone outside the team (with the "request" setting) tried to approve a test on
// a PR; if their Detectline account is linked to GitHub, owners and moderators can add them in one click.
export const teamJoinRequests = pgTable(
  "team_join_requests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    teamId: uuid("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    githubLogin: text("github_login"),
    repoFullName: text("repo_full_name"),
    prNumber: integer("pr_number"),
    status: text("status").notNull().default("pending"), // pending | accepted | declined
    decidedBy: text("decided_by").references(() => user.id, { onDelete: "set null" }),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex("team_join_requests_pending_idx")
      .on(t.teamId, t.userId)
      .where(sql`${t.status} = 'pending'`),
    index("team_join_requests_team_idx").on(t.teamId, t.status),
  ],
);

// GitHub App installations. id = GitHub's installation id (payload.installation.id).
export const githubInstallations = pgTable("github_installations", {
  id: bigint("id", { mode: "number" }).primaryKey(),
  accountLogin: text("account_login").notNull(),
  accountType: text("account_type").notNull(), // User | Organization
  suspendedAt: timestamp("suspended_at", { withTimezone: true }),
  // The team the installation is linked to: its runs belong to this team. The team owner links it
  // after GitHub sign-in confirms they can see the installation
  // (routes/github-account.ts). userId is the person who linked it (for history).
  teamId: uuid("team_id").references(() => teams.id, { onDelete: "set null" }),
  userId: text("user_id").references(() => user.id, { onDelete: "set null" }),
  linkedAt: timestamp("linked_at", { withTimezone: true }),
  linkedByGithubLogin: text("linked_by_github_login"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

// Repositories the installation can access. id = GitHub's repository id.
export const githubRepos = pgTable(
  "github_repos",
  {
    id: bigint("id", { mode: "number" }).primaryKey(),
    installationId: bigint("installation_id", { mode: "number" })
      .notNull()
      .references(() => githubInstallations.id, { onDelete: "cascade" }),
    fullName: text("full_name").notNull(), // owner/name
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index("github_repos_installation_id_idx").on(t.installationId)],
);

// Users, sessions, accounts (Better Auth). The file was generated with the Better Auth CLI.
export * from "./auth-schema";


// Approval requests per PR. Created when the preview is ready (or from an @detectline comment);
// a comment with the estimated cost and an "Action required" check go to the PR. The run starts
// when someone with write access approves.
//
// States:
//   waiting_preview  @detectline was posted but this commit's preview isn't ready yet
//   pending          comment and check sent, waiting for a decision
//   approved         approved, run_id set
//   skipped          someone chose "Skip"
//   expired          a new commit arrived or the PR closed
export const approvals = pgTable(
  "approvals",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    installationId: bigint("installation_id", { mode: "number" }).notNull(),
    repoId: bigint("repo_id", { mode: "number" }).notNull(),
    repoFullName: text("repo_full_name").notNull(),
    prNumber: integer("pr_number").notNull(),
    headSha: text("head_sha").notNull(),
    previewUrl: text("preview_url"),
    flowName: text("flow_name").notNull(),
    instructions: text("instructions").notNull(),
    estimateUsd: numeric("estimate_usd", { precision: 12, scale: 6, mode: "number" }).notNull(),
    status: text("status").notNull().default("pending"),
    trigger: text("trigger").notNull(), // auto | comment
    requestedBy: text("requested_by"), // user who posted @detectline (comment)
    commentId: bigint("comment_id", { mode: "number" }),
    checkRunId: bigint("check_run_id", { mode: "number" }),
    decidedBy: text("decided_by"),
    // Who decided: GitHub's numeric id and (if linked) Detectline user
    decidedByGithubId: bigint("decided_by_github_id", { mode: "number" }),
    decidedByUserId: text("decided_by_user_id").references(() => user.id, {
      onDelete: "set null",
    }),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    // Nobody ticked the box: started because it was under the project's auto-approve limit
    autoApproved: boolean("auto_approved").notNull().default(false),
    runId: uuid("run_id").references(() => runs.id, { onDelete: "set null" }),
    // On approval a separate run is created per device; estimateUsd is per run
    devices: jsonb("devices").$type<RunDevice[]>().notNull().default(["desktop"]),
    // The repository's selected model when the request was opened; estimateUsd is computed for it
    modelTier: text("model_tier").notNull().default("haiku"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    // At most one auto-approval request per commit (several deployment_status events can
    // arrive for the same SHA: redeploys, multiple environments...)
    uniqueIndex("approvals_auto_unique")
      .on(t.repoId, t.prNumber, t.headSha)
      .where(sql`${t.trigger} = 'auto'`),
    index("approvals_pr_idx").on(t.repoId, t.prNumber, t.status),
  ],
);

// LEGACY: notes now live in project_notes. On startup the api moves the notes in this table to
// project_notes (runs/project-notes.ts, migrateLegacyContexts). To be removed in a later release.
//
// Project notes per repository. At the end of each test the agent reports what it learned (routes,
// coupon/tax rules, payment providers); it accumulates here and is given to the agent in later
// tests of the same repository. Keyed by GitHub repository id, so it survives renames.
export const projectContexts = pgTable("project_contexts", {
  repoId: bigint("repo_id", { mode: "number" }).primaryKey(),
  repoFullName: text("repo_full_name").notNull(),
  notes: jsonb("notes")
    .$type<string[]>()
    .notNull()
    .default(sql`'[]'::jsonb`),
  paymentProviders: jsonb("payment_providers")
    .$type<string[]>()
    .notNull()
    .default(sql`'[]'::jsonb`),
  suggestedFlows: jsonb("suggested_flows")
    .$type<string[]>()
    .notNull()
    .default(sql`'[]'::jsonb`),
  sourceRunId: uuid("source_run_id"), // run that last updated it
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

// Project notes: per repository, one note per row.
//
// - kind: fact (information given to the agent), flow (a flow suggested for testing), provider
//   (payment provider).
// - status:
//     active   given to the agent (from PRs merged into main, or from the user)
//     pending  learned on an unmerged PR; given only to that PR's tests. Becomes active when the
//              PR merges, deleted if it closes without merging.
//     deleted  deleted by the user; the agent can't add the same note again (the user can)
// - source: agent (learned by the agent) or user (added or edited by the user). User notes
//   are never deleted automatically.
// - norm: lowercased, whitespace-collapsed text for catching duplicates.
export const projectNotes = pgTable(
  "project_notes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    repoId: bigint("repo_id", { mode: "number" }).notNull(),
    kind: text("kind").notNull(), // fact | flow | provider
    text: text("text").notNull(),
    norm: text("norm").notNull(),
    status: text("status").notNull(), // active | pending | deleted
    source: text("source").notNull(), // agent | user
    prNumber: integer("pr_number"), // PR where the agent first learned the note
    // Every PR the note was seen on: the note becomes active when one of them merges
    seenInPrs: integer("seen_in_prs")
      .array()
      .notNull()
      .default(sql`'{}'::integer[]`),
    sourceRunId: uuid("source_run_id"), // run where it was first learned
    seenCount: integer("seen_count").notNull().default(1), // how many runs saw it again
    // Evidence for agent notes: quote from the page, page path, step and run (last 5 sightings)
    evidence: jsonb("evidence")
      .$type<NoteEvidence[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex("project_notes_repo_kind_norm_idx").on(t.repoId, t.kind, t.norm),
    index("project_notes_repo_status_idx").on(t.repoId, t.status),
  ],
);
export type ProjectNote = typeof projectNotes.$inferSelect;

export interface NoteEvidence {
  quote: string;
  url: string;
  step: number;
  runId: string;
  prNumber: number | null;
  at: string;
}

// Preview access settings per repository. Encrypted fields use secrets.ts; plain text is never
// written to the database.
export const repoSettings = pgTable(
  "repo_settings",
  {
    repoId: bigint("repo_id", { mode: "number" }).primaryKey(),
    // Vercel "Protection Bypass for Automation" secret (encrypted)
    vercelBypassEnc: text("vercel_bypass_enc"),
    vercelBypassLast4: text("vercel_bypass_last4"), // last 4 characters, to recognize it on screen
    // Password-protected preview (HTTP Basic auth): username in plain text, password encrypted. Added
    // as an Authorization header only to requests to the preview's own address
    basicAuthUser: text("basic_auth_user"),
    basicAuthPassEnc: text("basic_auth_pass_enc"),
    // Preview behind Cloudflare Access: service token (Client ID plain, secret encrypted)
    cfAccessClientId: text("cf_access_client_id"),
    cfAccessSecretEnc: text("cf_access_secret_enc"),
    // If set, every approved test also runs on this phone (galaxy_s24 | pixel_10_pro | iphone_17_pro)
    mobileDevice: text("mobile_device"),
    // Model for tests (haiku | sonnet | opus); Haiku if empty. Step cost depends on the model.
    modelTier: text("model_tier"),
    // The customer doesn't want this repository's tests used for training: no traces collected,
    // incoming traces aren't written, existing traces are deleted when turned on
    trainingOptOut: boolean("training_opt_out").notNull().default(false),
    // Standing team instructions: added to the flow instructions of every test (at most 10 lines)
    teamInstructions: jsonb("team_instructions").$type<string[]>(),
    // Browser language (BCP 47, e.g. en-US) and time zone (IANA, e.g. Europe/Berlin) for tests;
    // empty = the worker default (en-US, the server's time zone)
    browserLocale: text("browser_locale"),
    browserTimezone: text("browser_timezone"),
    // The language the site declares (<html lang> on the first page of the latest test); tests open
    // in this language when browserLocale is empty
    detectedLocale: text("detected_locale"),
    // Double-click check on the final submit button after a passing test (creates an extra order)
    doubleSubmitProbe: boolean("double_submit_probe").notNull().default(false),
    // "Problem found" notifications (notify.ts): Slack Incoming Webhook URL (encrypted) and
    // whether to email the account
    slackWebhookEnc: text("slack_webhook_enc"),
    slackWebhookLast4: text("slack_webhook_last4"),
    notifyEmail: boolean("notify_email").notNull().default(false),
    // Discord and Microsoft Teams (Workflows) webhook URLs (encrypted), like Slack
    discordWebhookEnc: text("discord_webhook_enc"),
    discordWebhookLast4: text("discord_webhook_last4"),
    teamsWebhookEnc: text("teams_webhook_enc"),
    teamsWebhookLast4: text("teams_webhook_last4"),
    // Approval requests go to the Slack channel too; the link in the message approves in Detectline
    slackApprovals: boolean("slack_approvals").notNull().default(false),
    // Opening issues from a test that found a problem (issues/trackers.ts): github | linear | jira; off if empty.
    // Linear: API key (encrypted) and team key. Jira: site, email, API token (encrypted),
    // project key.
    issueTracker: text("issue_tracker"),
    linearKeyEnc: text("linear_key_enc"),
    linearKeyLast4: text("linear_key_last4"),
    linearTeamKey: text("linear_team_key"),
    jiraSite: text("jira_site"),
    jiraEmail: text("jira_email"),
    jiraTokenEnc: text("jira_token_enc"),
    jiraProjectKey: text("jira_project_key"),
    // Language of PR comments, checks and notifications (i18n.ts): en | tr
    reportLanguage: text("report_language").notNull().default("en"),
    // README badge (/badge/<token>.svg): an unguessable link; badge off when null
    badgeToken: text("badge_token"),
    // Auto-approve (github/auto-approve.ts): when the preview is ready, tests whose estimate is under
    // this amount start without approval on behalf of the team member who opened the PR. Off if empty.
    autoApproveMaxUsd: numeric("auto_approve_max_usd", { precision: 12, scale: 2, mode: "number" }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  // Unique index (not a constraint): drizzle-kit push adds it to a filled table without prompting
  (t) => [uniqueIndex("repo_settings_badge_token_idx").on(t.badgeToken)],
);

// Test accounts the agent can sign in with. The password is stored encrypted and never reaches the
// dashboard or the model: the worker fetches it from the api at the start of a run and types it itself.
export const testAccounts = pgTable(
  "test_accounts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    repoId: bigint("repo_id", { mode: "number" }).notNull(),
    label: text("label").notNull(), // e.g. "Customer", "Admin"
    username: text("username").notNull(),
    passwordEnc: text("password_enc").notNull(),
    loginUrl: text("login_url"), // e.g. /login (relative or absolute)
    notes: text("notes"), // e.g. "2FA off"
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex("test_accounts_repo_label_idx").on(t.repoId, t.label)],
);
export type TestAccount = typeof testAccounts.$inferSelect;

// App map: pages the agent saw in tests (one row per repository and path pattern). No page content
// is stored, only the title, buttons, form fields and links.
// Same lifecycle as project notes: a new page seen on a PR starts "pending", becomes "active" when
// the PR merges, and is deleted if it closes without merging (runs/app-map.ts).
export const appPages = pgTable(
  "app_pages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    repoId: bigint("repo_id", { mode: "number" }).notNull(),
    path: text("path").notNull(), // e.g. /orders/:id
    title: text("title").notNull().default(""),
    headings: jsonb("headings")
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    buttons: jsonb("buttons")
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    fields: jsonb("fields")
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    links: jsonb("links")
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    status: text("status").notNull(), // active | pending
    prNumber: integer("pr_number"),
    seenInPrs: integer("seen_in_prs")
      .array()
      .notNull()
      .default(sql`'{}'::integer[]`),
    lastRunId: uuid("last_run_id"),
    seenCount: integer("seen_count").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex("app_pages_repo_path_idx").on(t.repoId, t.path)],
);
export type AppPage = typeof appPages.$inferSelect;

// Problem memory: problems found in tests (one row per repository, check type, label/text and
// page). Fixed problems are given to the agent as "regression checks" in later tests; if they fail
// again they count as "came back" (runs/bug-memory.ts).
//   status: open (still there) | fixed (the same check passed in a later test) |
//           dismissed (the user marked it a false alarm; never reopened)
export const knownBugs = pgTable(
  "known_bugs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    repoId: bigint("repo_id", { mode: "number" }).notNull(),
    check: text("check").notNull(), // check_amount | assert_text
    target: text("target").notNull(), // label or text
    targetNorm: text("target_norm").notNull(),
    page: text("page").notNull(), // e.g. /cart
    description: text("description").notNull(), // description of the latest failure
    status: text("status").notNull(),
    prNumber: integer("pr_number"), // PR where it was first found
    seenInPrs: integer("seen_in_prs")
      .array()
      .notNull()
      .default(sql`'{}'::integer[]`),
    firstRunId: uuid("first_run_id"),
    lastRunId: uuid("last_run_id"),
    fixedRunId: uuid("fixed_run_id"),
    fixedAt: timestamp("fixed_at", { withTimezone: true }),
    // One of the PRs the problem was seen on merged: the problem is in the main code. Such a problem
    // counts as fixed when it passes on another PR; a problem not in the main code (seen only on one
    // PR) counts as fixed only when it passes in a later test of that PR.
    inMain: boolean("in_main").notNull().default(false),
    regressions: integer("regressions").notNull().default(0), // how many times it came back
    occurrences: integer("occurrences").notNull().default(1),
    // Whether this check failed again in the independent retry of the latest failed test (runs/dismissals.ts)
    lastReproduced: boolean("last_reproduced").notNull().default(false),
    // False-alarm mark: who and when; whether the problem had reproduced when marked; whether the check
    // passed after a code change since the mark (the mark was wrong); how many times it failed since
    dismissedAt: timestamp("dismissed_at", { withTimezone: true }),
    dismissedBy: text("dismissed_by"),
    dismissedDespiteRepro: boolean("dismissed_despite_repro").notNull().default(false),
    dismissalOverturned: boolean("dismissal_overturned").notNull().default(false),
    failedAfterDismissal: integer("failed_after_dismissal").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex("known_bugs_key_idx").on(t.repoId, t.check, t.targetNorm, t.page),
    index("known_bugs_repo_status_idx").on(t.repoId, t.status),
  ],
);
export type KnownBugRow = typeof knownBugs.$inferSelect;

// Past links between files and pages (impact analysis, runs/impact.ts): which pages tests of PRs
// touching a file (or its folder, "src/cart/") visited and how many problems they found. No code
// is read; only the PR's changed file list and the test steps.
export const filePageLinks = pgTable(
  "file_page_links",
  {
    repoId: bigint("repo_id", { mode: "number" }).notNull(),
    fileKey: text("file_key").notNull(), // "src/cart/applyCoupon.ts" ya da "src/cart/"
    page: text("page").notNull(),
    visits: integer("visits").notNull().default(0),
    bugs: integer("bugs").notNull().default(0),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [primaryKey({ columns: [t.repoId, t.fileKey, t.page] })],
);

// First-load metrics of visited pages (worker browser/performance.ts → runs/perf.ts).
// The latest metrics for the same repository, device and path are the baseline for a new one.
export const pagePerf = pgTable(
  "page_perf",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    runId: uuid("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    repoId: bigint("repo_id", { mode: "number" }),
    prNumber: integer("pr_number"),
    device: text("device").notNull().default("desktop"),
    path: text("path").notNull(),
    data: jsonb("data").$type<PagePerformance>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index("page_perf_key_idx").on(t.repoId, t.device, t.path, t.createdAt),
    index("page_perf_run_idx").on(t.runId),
  ],
);

// The team's API keys (api-keys.ts): the CLI, CI and the MCP server start tests and read results
// with them. The key itself isn't stored, only its SHA-256; its prefix is shown on screen.
export const apiKeys = pgTable(
  "api_keys",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    teamId: uuid("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    // First 11 characters like "dl_AbCd1234", to recognize the key
    prefix: text("prefix").notNull(),
    hash: text("hash").notNull().unique(),
    // Scope: full (starts tests and reads) | read (read only)
    scope: text("scope").notNull().default("full"),
    // If set, the key sees only this project and starts tests only there
    repoId: bigint("repo_id", { mode: "number" }),
    // Tests started with the key this month can't exceed this (USD); empty = the team's limit
    monthlyLimitUsd: numeric("monthly_limit_usd", { precision: 12, scale: 2, mode: "number" }),
    // Stops working after this time; empty = no expiry
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (t) => [index("api_keys_team_idx").on(t.teamId)],
);

// Saved flows (runs/saved-flows.ts): write a name and instructions once in a project, then call it
// with "@detectline <name>", the CLI/API ("flow") and MCP. Names are unique per project
// (case-insensitive).
export const savedFlows = pgTable(
  "saved_flows",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    repoId: bigint("repo_id", { mode: "number" }).notNull(),
    name: text("name").notNull(),
    // Lowercased name for comparison
    nameKey: text("name_key").notNull(),
    instructions: text("instructions").notNull(),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex("saved_flows_repo_name_idx").on(t.repoId, t.nameKey)],
);

// Admin panel records (admin/): every admin action and view, including attempts to enter the
// panel. Append-only; no endpoint deletes or changes them.
export const adminAuditLog = pgTable(
  "admin_audit_log",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    actorUserId: text("actor_user_id"),
    actorEmail: text("actor_email"),
    // auth | user | team | billing | view | security
    category: text("category").notNull(),
    action: text("action").notNull(),
    target: text("target"),
    details: jsonb("details").$type<Record<string, unknown>>(),
    ip: text("ip"),
    userAgent: text("user_agent"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index("admin_audit_log_created_idx").on(t.createdAt),
    index("admin_audit_log_category_idx").on(t.category, t.createdAt),
  ],
);

