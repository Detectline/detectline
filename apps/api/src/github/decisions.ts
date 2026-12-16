/**
 * Approval decisions and re-runs with @detectline.
 *
 *   issue_comment.edited          the "Run test" or "Skip" box was ticked in the approval comment
 *   check_run.requested_action    a button was pressed on the "Detectline approval" check
 *   issue_comment.created         "@detectline [instructions]" was posted on the PR -> new approval request
 *                                 ("@detectline mobile [instructions]": phone only;
 *                                 "@detectline <saved flow>[: extra]": the project's saved flow)
 *
 * Who can decide: teams/approval-gate.ts (write access to the repository + Detectline team
 * membership depending on the team's setting; always a member for fork and bot PRs). People are
 * recognized by their numeric GitHub id; the approver's id and Detectline user are written to the
 * approval and the run. On approval a run is created per device (desktop, plus the phone if the
 * setting is on); each one's "Detectline" / "Detectline (Galaxy S24)" check opens as "queued" and
 * the job is queued.
 */
import { and, eq } from "drizzle-orm";
import { user } from "../db/auth-schema";
import {
  DEVICE_LABEL,
  type ChangedFile,
  type MobileDevice,
  type RunDevice,
} from "@detectline/shared";
import type { FastifyBaseLogger } from "fastify";
import { db } from "../db/client";
import { approvals, githubInstallations, runs } from "../db/schema";
import { holdEstimate, lockTeam, modelBudgetFor, tierOf } from "../costs";
import { hasModelKey } from "../teams/model-key";
import {
  checkMemberLimit,
  checkTeamLimit,
  higherRoleText,
  type LimitCheck,
  type TeamLimitCheck,
} from "../teams/spend-limits";
import { envCheckName } from "../app-env";
import { env } from "../env";
import { redis } from "../redis";
import { enqueueRun, insertRun, type NewRun } from "../runs/create";
import {
  githubApp,
  installationOctokit,
  isAllowedInstallation,
  type InstallationOctokit,
} from "./app";
import {
  APPROVAL_CHECK_NAME,
  DEFAULT_FLOW,
  approvalIdFromComment,
  defaultDevices,
  devicesOf,
  expireApprovals,
  approvalPricing,
  repoMobileDevice,
  totalEstimate,
  parseCheckboxes,
  postApprovalPrompt,
  splitRepo,
  syncApprovalOnGithub,
  type Approval,
} from "./approvals";
import { findPreviewForSha, safePreviewUrl } from "./pr-detection";
import { sendJoinRequestEmail } from "../mailer";
import { approvalGate, isUntrustedPr, type GateResult } from "../teams/approval-gate";
import {
  memberForGithubId,
  openJoinRequest,
  rememberGithubLogin,
  teamOfInstallation,
  userForGithubId,
} from "../teams/github-identity";
import { audit, userLabel } from "../teams/audit";
import { RUNS_BLOCKED_TEXT, runsBlocked } from "../teams/run-block";
import { flowInstructions, listFlows, matchFlow } from "../runs/saved-flows";

// Staging'de "Detectline [staging]" (app-env.ts)
export const RUN_CHECK_NAME = envCheckName("Detectline");
/** The run's check name: desktop and phone checks on the same commit shouldn't overwrite each other. */
export const runCheckName = (device: RunDevice) =>
  device === "desktop" ? RUN_CHECK_NAME : `${RUN_CHECK_NAME} (${DEVICE_LABEL[device]})`;

type Decision = "approve" | "skip";

/** The GitHub user making the decision (sender in the webhook). */
export interface Actor {
  login: string;
  /** GitHub's numeric user id: people are recognized by it (usernames can change). */
  id: number;
  type?: string;
}

/** Whether the user has write access to the repository (admin and maintain count too) */
export async function canWrite(
  gh: InstallationOctokit,
  fullName: string,
  login: string,
): Promise<boolean> {
  const { owner, repo } = splitRepo(fullName);
  try {
    const res = await gh.request("GET /repos/{owner}/{repo}/collaborators/{username}/permission", {
      owner,
      repo,
      username: login,
    });
    // "permission" is the legacy field: maintain comes back as write, triage as read
    return res.data.permission === "admin" || res.data.permission === "write";
  } catch (err) {
    if ((err as { status?: number }).status === 404) return false;
    throw err;
  }
}

/**
 * Reply to an unauthorized attempt: at most once per user per PR per day
 * (so nobody can make the bot spam comments on public repositories).
 */
async function shouldReplyDenied(repoId: number, prNumber: number, login: string) {
  const key = `gh:denied:${repoId}:${prNumber}:${login.toLowerCase()}`;
  return (await redis.set(key, "1", "EX", 86_400, "NX")) === "OK";
}

/** Posts a plain comment on the PR (e.g. "no Anthropic key", "you don't have permission"). */
async function replyOnPr(gh: InstallationOctokit, a: Approval, body: string) {
  const { owner, repo } = splitRepo(a.repoFullName);
  await gh.request("POST /repos/{owner}/{repo}/issues/{issue_number}/comments", {
    owner,
    repo,
    issue_number: a.prNumber,
    body,
  });
}

export interface PullRequest {
  state: string;
  title: string;
  body: string | null;
  head: { sha: string; repo?: { full_name?: string } | null };
  user?: { login?: string; id?: number; type?: string } | null;
  changed_files?: number;
}

// Upper bound for the changed-file list sent to the agent (the worker shows the first 100)
const MAX_CHANGED_FILES = 300;

interface PrFile {
  filename: string;
  status?: string;
  previous_filename?: string;
  additions?: number;
  deletions?: number;
}

/**
 * Reads the files changed in the PR (100 per page, at most 300). The agent uses them to focus the
 * test on pages the change affects. Empty list if they can't be read: the test goes on without it.
 */
export async function getChangedFiles(
  gh: Pick<InstallationOctokit, "request">,
  fullName: string,
  number: number,
): Promise<ChangedFile[]> {
  const { owner, repo } = splitRepo(fullName);
  const files: ChangedFile[] = [];
  for (let page = 1; files.length < MAX_CHANGED_FILES; page++) {
    const res = await gh.request("GET /repos/{owner}/{repo}/pulls/{pull_number}/files", {
      owner,
      repo,
      pull_number: number,
      per_page: 100,
      page,
    });
    const batch = res.data as unknown as PrFile[];
    for (const f of batch) {
      files.push({
        path: f.filename,
        ...(f.status ? { status: f.status } : {}),
        ...(f.previous_filename ? { previousPath: f.previous_filename } : {}),
        ...(typeof f.additions === "number" ? { additions: f.additions } : {}),
        ...(typeof f.deletions === "number" ? { deletions: f.deletions } : {}),
      });
    }
    if (batch.length < 100) break;
  }
  return files.slice(0, MAX_CHANGED_FILES);
}

/** Reads the PR's current state (open, head commit, title/description) from GitHub. */
export async function getPr(gh: InstallationOctokit, fullName: string, number: number) {
  const { owner, repo } = splitRepo(fullName);
  const res = await gh.request("GET /repos/{owner}/{repo}/pulls/{pull_number}", {
    owner,
    repo,
    pull_number: number,
  });
  return res.data as unknown as PullRequest;
}

export interface Target {
  installationId: number;
  repoId: number;
  repoFullName: string;
  prNumber: number;
}

/** Whether the person can decide on this PR (write access + team membership + the team's setting) */
export async function judge(gh: InstallationOctokit, t: Target, actor: Actor, pr: PullRequest) {
  void rememberGithubLogin(actor.id, actor.login);
  const hasWrite = await canWrite(gh, t.repoFullName, actor.login);
  const team = await teamOfInstallation(t.installationId);
  const member = team && hasWrite ? await memberForGithubId(team.teamId, actor.id) : null;
  const gate = approvalGate({
    hasWrite,
    actorIsBot: actor.type === "Bot",
    isMember: Boolean(member),
    policy: team?.policy ?? "anyone",
    untrustedPr: isUntrustedPr(pr, t.repoFullName),
  });
  return { gate, team, userId: member?.userId ?? null };
}

/**
 * The rule didn't pass: the reason is posted on the PR (once per person per PR per day) and, with the
 * "request" setting, a join request opens if the person's Detectline account is linked to GitHub.
 */
export async function explainDenied(
  gh: InstallationOctokit,
  t: Target,
  actor: Actor,
  gate: Exclude<GateResult, { ok: true }>,
  team: { teamId: string; name: string } | null,
  kind: "approve" | "request",
  log: FastifyBaseLogger,
) {
  const who = `@${actor.login}`;
  const scope = "the Detectline team for this repository";
  let joinAsked = false;
  if (gate.joinRequest && team) {
    const userId = await userForGithubId(actor.id);
    if (userId) {
      const res = await openJoinRequest({
        teamId: team.teamId,
        userId,
        githubLogin: actor.login,
        repoFullName: t.repoFullName,
        prNumber: t.prNumber,
      });
      joinAsked = true;
      if (res.created) {
        void sendJoinRequestEmail({
          to: res.notify,
          teamName: team.name,
          githubLogin: actor.login,
          repoFullName: t.repoFullName,
          prNumber: t.prNumber,
          url: `${env.webOrigin}/dashboard/team`,
        }).catch((err: unknown) => log.error({ err }, "Couldn't send the join request email"));
      }
    }
  }
  if (!(await shouldReplyDenied(t.repoId, t.prNumber, actor.login))) return;

  let body: string;
  if (gate.reason === "no_write") {
    body =
      kind === "approve"
        ? `${who} only people with write access to this repository can approve or skip Detectline runs.`
        : `${who} only people with write access to this repository can request Detectline runs.`;
  } else if (gate.reason === "members_only") {
    body = `${who} only members of ${scope} can ${kind === "approve" ? "approve or skip" : "request"} Detectline runs.`;
  } else if (!gate.joinRequest) {
    // Fork or bot PR (or a bot made the decision): a member's approval is always required
    body = `${who} this pull request comes from a fork or a bot, so a member of ${scope} needs to ${
      kind === "approve" ? "approve the run" : "approve this request before it runs"
    }.`;
  } else {
    const what =
      kind === "approve"
        ? "so the run wasn't started. A team member needs to approve it."
        : "so a team member needs to approve this request before it runs.";
    body =
      `${who} you aren't a member of ${scope}, ${what} ` +
      (joinAsked
        ? "We've asked the team's owner and moderators to add you."
        : `If you're on the team, sign in at ${env.webOrigin}/sign-in with GitHub, or connect GitHub in your Detectline settings, so we can recognize you.`);
  }
  await gh.request("POST /repos/{owner}/{repo}/issues/{issue_number}/comments", {
    ...splitRepo(t.repoFullName),
    issue_number: t.prNumber,
    body: body.trim(),
  });
}

/**
 * Applies a decision. If the approval is no longer waiting (someone decided first, it expired)
 * it does nothing except rewrite the comment to match the real state.
 */
export async function decide(
  approvalId: string,
  decision: Decision,
  by: Actor,
  log: FastifyBaseLogger,
  /** auto: under the project's auto-approve limit, on behalf of the member who opened the PR (auto-approve.ts) */
  opts: { auto?: boolean } = {},
): Promise<void> {
  const actor = by.login;
  const [a] = await db.select().from(approvals).where(eq(approvals.id, approvalId));
  if (!a) return;
  const gh = await installationOctokit(a.installationId);

  if (a.status !== "pending") {
    // Don't leave the box ticked: rewrite the comment to match the current state
    await syncApprovalOnGithub(a);
    return;
  }

  // Is the PR still open and on this commit? If not, the request expires. (Fork / bot info comes from here too.)
  const pr = await getPr(gh, a.repoFullName, a.prNumber);
  if (pr.state !== "open" || pr.head.sha !== a.headSha) {
    await expireApprovals(
      a.repoId,
      a.prNumber,
      pr.state !== "open" ? "closed" : "new_commit",
      pr.state === "open" ? pr.head.sha : undefined,
    );
    return;
  }

  const verdict = await judge(gh, a, by, pr);
  if (!verdict.gate.ok) {
    log.info({ approval: a.id, actor, reason: verdict.gate.reason }, "Unauthorized approval attempt");
    await syncApprovalOnGithub(a);
    await explainDenied(gh, a, by, verdict.gate, verdict.team, "approve", log);
    return;
  }
  // The GitHub identity of a suspended account (admin panel) can't approve or skip
  if (verdict.userId) {
    const [u] = await db
      .select({ bannedAt: user.bannedAt })
      .from(user)
      .where(eq(user.id, verdict.userId));
    if (u?.bannedAt) {
      log.info({ approval: a.id, actor }, "Approval attempt by a suspended account");
      await syncApprovalOnGithub(a);
      await replyOnPr(
        gh,
        a,
        `@${actor} this Detectline account is suspended, so it can't approve tests.`,
      );
      return;
    }
  }
  // Who decided: GitHub identity and (if a team member) Detectline user
  const decider = {
    decidedBy: actor,
    decidedByGithubId: by.id,
    decidedByUserId: verdict.userId,
    decidedAt: new Date(),
  };

  if (decision === "skip") {
    const [skipped] = await db
      .update(approvals)
      .set({ status: "skipped", ...decider, updatedAt: new Date() })
      .where(and(eq(approvals.id, a.id), eq(approvals.status, "pending")))
      .returning();
    if (skipped) await syncApprovalOnGithub(skipped);
    return;
  }

  if (!env.runsEnabled) {
    // The worker isn't live: keep the approval waiting
    await syncApprovalOnGithub(a);
    await replyOnPr(gh, a, "Detectline test runs are not enabled yet.");
    return;
  }

  // The team the run belongs to: the Detectline team the installation is linked to
  const [inst] = await db
    .select({ teamId: githubInstallations.teamId, userId: githubInstallations.userId })
    .from(githubInstallations)
    .where(eq(githubInstallations.id, a.installationId));
  const payerTeamId = inst?.teamId ?? null;
  if (!payerTeamId) {
    await syncApprovalOnGithub(a);
    await replyOnPr(
      gh,
      a,
      `@${actor} this GitHub installation isn't connected to a Detectline team yet, so the run can't be paid for. ` +
        `The team owner can connect it at ${env.webOrigin}/dashboard/github, then approve again.`,
    );
    return;
  }

  const changedFiles = await getChangedFiles(gh, a.repoFullName, a.prNumber).catch(
    (err: unknown) => {
      log.warn({ err, approval: a.id }, "Couldn't read changed files, the test starts without them");
      return [] as ChangedFile[];
    },
  );

  const devices = devicesOf(a);
  const baseRun: NewRun = {
    baseUrl: a.previewUrl!,
    flow: { name: a.flowName, instructions: a.instructions },
    userId: inst?.userId ?? null,
    teamId: payerTeamId,
    trigger: a.trigger === "comment" ? "comment" : "auto",
    triggeredBy: actor,
    triggeredByGithubId: by.id,
    triggeredByUserId: verdict.userId,
    github: {
      installationId: a.installationId,
      repoId: a.repoId,
      repoFullName: a.repoFullName,
      prNumber: a.prNumber,
      prTitle: pr.title,
      prBody: pr.body ?? "",
      headSha: a.headSha,
      ...(changedFiles.length && {
        changedFiles,
        changedFilesTotal: Math.max(pr.changed_files ?? 0, changedFiles.length),
      }),
    },
  };

  // Each device gets its own run (same GitHub context; the check id is per run)
  const model = tierOf(a.modelTier);
  const newRuns: NewRun[] = devices.map((device) => ({
    ...baseRun,
    device,
    model,
    modelBudgetUsd: modelBudgetFor(a.estimateUsd),
    github: { ...baseRun.github! },
  }));

  // Tests run on the team's Anthropic key: without one the request stays pending
  if (!(await hasModelKey(payerTeamId))) {
    await syncApprovalOnGithub(a);
    await replyOnPr(
      gh,
      a,
      `@${actor} this repository's Detectline account has no Anthropic API key yet, so the test can't run. ` +
        `Add one at ${env.webOrigin}/dashboard/usage, then approve again.`,
    );
    log.info({ approval: a.id, team: payerTeamId }, "No Anthropic key");
    return;
  }

  // The approval, the run rows and the estimate hold in one transaction: all or nothing.
  class LimitReached extends Error {
    constructor(readonly check: Exclude<LimitCheck, { ok: true }>) {
      super("limit_reached");
    }
  }
  class RunsBlocked extends Error {
    constructor() {
      super("runs_blocked");
    }
  }
  class TeamLimitReached extends Error {
    constructor(readonly check: Exclude<TeamLimitCheck, { ok: true }>) {
      super("team_limit_reached");
    }
  }
  const result = await db
    .transaction(async (tx) => {
      const [approved] = await tx
        .update(approvals)
        .set({
          status: "approved",
          ...decider,
          autoApproved: opts.auto === true,
          updatedAt: new Date(),
        })
        .where(and(eq(approvals.id, a.id), eq(approvals.status, "pending")))
        .returning();
      if (!approved) return null; // someone else decided at the same time
      // If the approver is a team member, their monthly spending limit (teams/spend-limits.ts). Same
      // team lock as the estimate hold: two concurrent approvals can't exceed the limit together.
      // The team's monthly limit uses the same lock (whoever approves).
      await lockTeam(tx, payerTeamId);
      // If the team's tests are blocked (teams/run-block.ts) the approval is rolled back
      if (await runsBlocked(payerTeamId, tx)) throw new RunsBlocked();
      const teamLimit = await checkTeamLimit(tx, {
        teamId: payerTeamId,
        amountUsd: totalEstimate(a),
      });
      if (!teamLimit.ok) throw new TeamLimitReached(teamLimit);
      if (verdict.userId) {
        const limit = await checkMemberLimit(tx, {
          teamId: payerTeamId,
          userId: verdict.userId,
          amountUsd: totalEstimate(a),
        });
        if (!limit.ok) throw new LimitReached(limit);
      }
      const created = [];
      for (const nr of newRuns) {
        const run = await insertRun(nr, tx);
        await holdEstimate(tx, { runId: run.id, amountUsd: a.estimateUsd });
        created.push(run);
      }
      if (payerTeamId) {
        await audit(
          {
            teamId: payerTeamId,
            actor: {
              id: verdict.userId ?? null,
              label: verdict.userId ? undefined : `@${actor}`,
              name: verdict.userId ? ((await userLabel(verdict.userId)) ?? `@${actor}`) : null,
            },
            action: "run.approved",
            target: `${a.repoFullName}#${a.prNumber}`,
            details: {
              estimateUsd: totalEstimate(a),
              runs: created.length,
              githubLogin: actor,
              ...(opts.auto && { auto: true }),
            },
          },
          tx,
        );
      }
      // The approval links to the first (desktop) run
      const [linked] = await tx
        .update(approvals)
        .set({ runId: created[0]!.id })
        .where(eq(approvals.id, a.id))
        .returning();
      return { approval: linked!, created };
    })
    .catch(async (err: unknown) => {
      if (err instanceof RunsBlocked) {
        await syncApprovalOnGithub(a);
        await replyOnPr(gh, a, `@${actor} ${RUNS_BLOCKED_TEXT}`);
        log.info({ approval: a.id, team: payerTeamId }, "The team's tests are blocked");
        return "limit" as const;
      }
      if (err instanceof TeamLimitReached) {
        await syncApprovalOnGithub(a);
        if (await shouldReplyDenied(a.repoId, a.prNumber, actor)) {
          await replyOnPr(gh, a, teamLimitReachedText(actor, totalEstimate(a), err.check));
        }
        log.info({ approval: a.id, actor, ...err.check }, "The team's monthly limit is reached");
        return "limit" as const;
      }
      if (err instanceof LimitReached) {
        const { role, limitUsd, spentUsd } = err.check;
        await syncApprovalOnGithub(a);
        if (await shouldReplyDenied(a.repoId, a.prNumber, actor)) {
          await replyOnPr(gh, a, limitReachedText(actor, totalEstimate(a), err.check));
        }
        log.info({ approval: a.id, actor, role, limitUsd, spentUsd }, "Monthly limit reached");
        return "limit" as const;
      }
      throw err;
    });
  if (!result || result === "limit") return;
  const { approval, created } = result;
  // If one run can't be queued (that run becomes "error") the others still start
  for (const [i, run] of created.entries()) {
    await startRun(gh, a, actor, run.id, newRuns[i]!, log, opts.auto === true).catch(
      (err: unknown) => log.error({ err, run: run.id }, "Couldn't queue the run"),
    );
  }
  await syncApprovalOnGithub(approval);
  log.info(
    { approval: approval.id, runs: created.map((r) => r.id), devices, actor },
    "Run approved",
  );
}

/** Text posted on the PR when the monthly limit is reached (English). */
export function limitReachedText(
  actor: string,
  estimateUsd: number,
  check: Exclude<LimitCheck, { ok: true }>,
): string {
  const who = higherRoleText(check.role);
  return (
    `@${actor} this run needs $${estimateUsd.toFixed(2)}, which would go over your monthly Detectline limit on this team ` +
    `($${check.spentUsd.toFixed(2)} of $${check.limitUsd.toFixed(2)} used this month), so it wasn't started. ` +
    `${who.charAt(0).toUpperCase()}${who.slice(1)} needs to approve it.`
  );
}

/** Text posted on the PR when the team's monthly limit is reached (English). */
export function teamLimitReachedText(
  actor: string,
  estimateUsd: number,
  check: Exclude<TeamLimitCheck, { ok: true }>,
): string {
  return (
    `@${actor} this run needs $${estimateUsd.toFixed(2)}, which would go over the team's monthly Detectline limit ` +
    `($${check.spentUsd.toFixed(2)} of $${check.limitUsd.toFixed(2)} used this month), so it wasn't started. ` +
    `The team owner can raise the limit at ${env.webOrigin}/dashboard/usage, then approve again.`
  );
}

/** Opens an approved run's check and queues the job. */
async function startRun(
  gh: InstallationOctokit,
  a: Approval,
  actor: string,
  runId: string,
  newRun: NewRun,
  log: FastifyBaseLogger,
  auto = false,
): Promise<void> {
  const run = { id: runId };

  // The run's check. The run still runs if it can't be opened.
  const { owner, repo } = splitRepo(a.repoFullName);
  try {
    const check = await gh.request("POST /repos/{owner}/{repo}/check-runs", {
      owner,
      repo,
      name: runCheckName(newRun.device ?? "desktop"),
      head_sha: a.headSha,
      external_id: run.id,
      details_url: `https://github.com/${a.repoFullName}/pull/${a.prNumber}`,
      status: "queued",
      output: {
        title: "Queued",
        summary: auto
          ? `Started automatically for @${actor} (within the project's auto-run limit). Testing ${a.previewUrl}`
          : `Approved by @${actor}. Testing ${a.previewUrl}`,
      },
    });
    const checkRunId = Number(check.data.id);
    await db.update(runs).set({ checkRunId }).where(eq(runs.id, run.id));
    newRun.github!.checkRunId = checkRunId;
  } catch (err) {
    log.error({ err, run: run.id }, "Couldn't open the run's check");
  }

  try {
    await enqueueRun(run.id, newRun);
  } catch (err) {
    // A run that didn't get queued shouldn't stay "queued" forever
    await db
      .update(runs)
      .set({ status: "error", summary: "Could not queue the run.", updatedAt: new Date() })
      .where(eq(runs.id, run.id));
    throw err;
  }
}

/** Extracts the instructions from an "@detectline ..." comment. null without a mention. */
export function parseMention(body: string): string | null {
  // Quotes and code blocks don't count (quoting an old request shouldn't open a new one)
  body = body
    .replace(/```[\s\S]*?```/g, "")
    .split("\n")
    .filter((l) => !l.trimStart().startsWith(">"))
    .join("\n");
  const m = body.match(/(^|\s)@detectline\b(?!\[|-)/i);
  if (!m) return null;
  return body
    .slice(m.index! + m[0].length)
    .trim()
    .slice(0, 2000);
}

/**
 * "@detectline mobile ..." / "@detectline phone ..." / "@detectline iphone ...": the device word
 * at the start of the instructions.
 * The word is removed from the instructions; the rest (may be empty) is the instructions.
 */
export function parseDeviceWord(text: string): {
  mobile: boolean;
  text: string;
  device?: MobileDevice;
} {
  const m = text.match(/^(mobile|phone|iphone|safari)\b[\s:,.-]*/i);
  if (!m) return { mobile: false, text };
  const rest = text.slice(m[0].length).trim();
  // "@detectline iphone": an iPhone (Safari) whatever the repository's phone setting
  return /^(iphone|safari)$/i.test(m[1]!)
    ? { mobile: true, text: rest, device: "iphone_17_pro" }
    : { mobile: true, text: rest };
}

/**
 * Wires up GitHub events: the box in the approval comment (Run test / Skip) and @detectline
 * comments. On approval the estimate is held and the run is created and queued.
 */
export function registerDecisionHandlers(log: FastifyBaseLogger) {
  const gh = githubApp;
  if (!gh) return;
  const appId = Number(env.github.appId);

  // Checkbox: our comment was edited
  gh.webhooks.on("issue_comment.edited", async ({ payload }) => {
    if (!isAllowedInstallation(payload.installation?.id)) return;
    const { comment, sender, changes } = payload;
    // Our own edits trigger this event too
    if (sender.type === "Bot") return;
    if (comment.performed_via_github_app?.id !== appId) return;
    const approvalId = approvalIdFromComment(comment.body);
    if (!approvalId) return;

    const [a] = await db
      .select({ repoId: approvals.repoId })
      .from(approvals)
      .where(eq(approvals.id, approvalId));
    if (!a || a.repoId !== payload.repository.id) return;

    const now = parseCheckboxes(comment.body);
    const before = parseCheckboxes(changes.body?.from ?? "");
    const run = now.run && !before.run;
    const skip = now.skip && !before.skip;
    if (run === skip) {
      // Both or neither newly ticked: fix the comment
      if (run || now.run || now.skip) {
        const [full] = await db.select().from(approvals).where(eq(approvals.id, approvalId));
        if (full) await syncApprovalOnGithub(full);
      }
      return;
    }
    await decide(
      approvalId,
      run ? "approve" : "skip",
      { login: sender.login, id: sender.id, type: sender.type },
      log,
    );
  });

  // Button on the check
  gh.webhooks.on("check_run.requested_action", async ({ payload }) => {
    if (!isAllowedInstallation(payload.installation?.id)) return;
    const { check_run: check, requested_action: action, sender } = payload;
    if (check.app?.id !== appId || check.name !== APPROVAL_CHECK_NAME) return;
    const approvalId = check.external_id;
    if (!approvalId || !action) return;
    if (action.identifier !== "approve" && action.identifier !== "skip") return;

    const [a] = await db
      .select({ repoId: approvals.repoId })
      .from(approvals)
      .where(eq(approvals.id, approvalId));
    if (!a || a.repoId !== payload.repository.id) return;
    await decide(
      approvalId,
      action.identifier,
      { login: sender.login, id: sender.id, type: sender.type },
      log,
    );
  });

  // @detectline: a new approval request (goes through the same approval flow)
  gh.webhooks.on("issue_comment.created", async ({ payload }) => {
    const installationId = payload.installation?.id;
    if (!isAllowedInstallation(installationId)) return;
    const { comment, issue, repository, sender } = payload;
    if (!issue.pull_request) return; // PR comments only
    // We don't answer our own comments. Human comments posted through another app
    // (GitHub Mobile, integrations) count as normal comments.
    if (sender.type === "Bot" || comment.performed_via_github_app?.id === appId) return;
    const mention = parseMention(comment.body);
    if (mention === null) return;
    const { mobile, text, device: askedDevice } = parseDeviceWord(mention);

    const octokit = await installationOctokit(installationId!);
    const pr = await getPr(octokit, repository.full_name, issue.number);
    if (pr.state !== "open") return;
    // Anyone can comment on public repositories; opening a request goes through the same rule
    // (teams/approval-gate.ts). When a member is required the request still opens, but a member approves it.
    const target: Target = {
      installationId: installationId!,
      repoId: repository.id,
      repoFullName: repository.full_name,
      prNumber: issue.number,
    };
    const by: Actor = { login: sender.login, id: sender.id, type: sender.type };
    const verdict = await judge(octokit, target, by, pr);
    if (!verdict.gate.ok && verdict.gate.reason !== "member_required") {
      log.info(
        { actor: sender.login, pr: issue.number, reason: verdict.gate.reason },
        "Unauthorized @detectline",
      );
      await explainDenied(octokit, target, by, verdict.gate, verdict.team, "request", log);
      return;
    }

    const previewUrl = await safePreviewUrl(
      await findPreviewForSha(octokit, repository.full_name, pr.head.sha, issue.number),
      log,
    );
    // "@detectline checkout" or "@detectline checkout: extra instructions": the project's saved flow
    const saved = text ? matchFlow(await listFlows(repository.id), text) : null;
    const [inserted] = await db
      .insert(approvals)
      .values({
        installationId: installationId!,
        repoId: repository.id,
        repoFullName: repository.full_name,
        prNumber: issue.number,
        headSha: pr.head.sha,
        previewUrl,
        flowName: saved ? saved.flow.name : text ? "Requested check" : DEFAULT_FLOW.name,
        instructions: saved
          ? flowInstructions(saved.flow, saved.extra)
          : text || DEFAULT_FLOW.instructions,
        ...(await approvalPricing(repository.id)),
        // "@detectline mobile": phone only (the repository's phone setting, otherwise Galaxy S24)
        devices: mobile
          ? [askedDevice ?? (await repoMobileDevice(repository.id)) ?? "galaxy_s24"]
          : await defaultDevices(repository.id),
        status: previewUrl ? "pending" : "waiting_preview",
        trigger: "comment",
        requestedBy: sender.login,
      })
      .returning({ id: approvals.id });
    await postApprovalPrompt(inserted!.id);
    if (!verdict.gate.ok) {
      await explainDenied(octokit, target, by, verdict.gate, verdict.team, "request", log);
    }
    log.info(
      { approval: inserted!.id, pr: issue.number, actor: sender.login },
      "@detectline request",
    );
  });
}
