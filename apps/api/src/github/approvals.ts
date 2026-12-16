/**
 * Approval requests: the comment with the estimated cost and the "Action required" check on the PR.
 *
 * Flow:
 *   1. Preview ready (deployment_status) or someone posted @detectline -> approvals row
 *   2. postApprovalPrompt: comment with checkboxes + "Detectline approval" check (Run test / Skip)
 *   3. Decision (decisions.ts) or new commit / PR closed (expireApprovals) -> comment and check are updated
 *
 * The <!-- detectline:approval:<id> --> marker at the top of the comment identifies the approval
 * when a box is ticked (issue_comment.edited). The check carries the same id as external_id.
 */
import { reportLanguageOf, type Lang } from "../i18n";
import { approverRuleText } from "../teams/approval-gate";
import { teamOfInstallation } from "../teams/github-identity";
import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { db } from "../db/client";
import {
  DEVICE_LABEL,
  MODEL_LABEL,
  MOBILE_DEVICES,
  type MobileDevice,
  type ModelTier,
  type RunDevice,
} from "@detectline/shared";
import { estimateForRepo, tierOf } from "../costs";
import { approvals, repoSettings } from "../db/schema";
import { installationOctokit } from "./app";
import { envCheckName } from "../app-env";
import { notifyApprovalOnSlack } from "../notify";

export type Approval = typeof approvals.$inferSelect;

export const APPROVAL_CHECK_NAME = envCheckName("Detectline approval");

// Default flow for automatic (preview ready) runs. Without project-specific flows the agent
// decides what to test from the PR title and description.
export const DEFAULT_FLOW = {
  name: "Preview check",
  instructions:
    "Open the preview and check that the pages and features touched by this pull request work. " +
    "Use the pull request title and description to decide what to test. Report anything broken.",
};

const MARKER = /<!-- detectline:approval:([0-9a-f-]{36}) -->/;

/** Reads the approval id hidden in the approval comment (to find the approval when the comment is edited). */
export function approvalIdFromComment(body: string | null | undefined): string | null {
  return body?.match(MARKER)?.[1] ?? null;
}

/** "owner/repo" -> { owner, repo } */
export function splitRepo(fullName: string): { owner: string; repo: string } {
  const [owner, repo] = fullName.split("/");
  return { owner: owner!, repo: repo! };
}

const usd = (n: number) => `$${n.toFixed(2)}`;
const shortSha = (sha: string) => sha.slice(0, 7);

/** The approval's devices (may be empty on old rows: desktop). */
import { devicesOf, totalEstimate } from "./estimate";
export { devicesOf, totalEstimate };

/** "on desktop and on a Galaxy S24 phone" */
export function devicesText(devices: RunDevice[], l: Lang = "en"): string {
  if (l === "tr")
    return devices
      .map((d) => (d === "desktop" ? "masaüstünde" : `${DEVICE_LABEL[d]} telefonda`))
      .join(" ve ");
  return devices
    .map((d) => (d === "desktop" ? "on desktop" : `on a ${DEVICE_LABEL[d]} phone`))
    .join(" and ");
}

/** The repository's mobile test setting (Projects page); null if none. */
export async function repoMobileDevice(repoId: number): Promise<MobileDevice | null> {
  const [s] = await db
    .select({ mobileDevice: repoSettings.mobileDevice })
    .from(repoSettings)
    .where(eq(repoSettings.repoId, repoId));
  const d = s?.mobileDevice;
  return d && (MOBILE_DEVICES as readonly string[]).includes(d) ? (d as MobileDevice) : null;
}

/** The repository's selected model (Projects page); Haiku if none. */
export async function repoModelTier(repoId: number): Promise<ModelTier> {
  const [s] = await db
    .select({ modelTier: repoSettings.modelTier })
    .from(repoSettings)
    .where(eq(repoSettings.repoId, repoId));
  return tierOf(s?.modelTier);
}

/**
 * Model and per-run estimate for a new approval request: from the repository's recent runs on this
 * model, or a fixed default without enough history.
 */
export async function approvalPricing(repoId: number) {
  const modelTier = await repoModelTier(repoId);
  const { estimateUsd } = await estimateForRepo(repoId, modelTier);
  return { modelTier, estimateUsd };
}

/** Devices for automatic tests: always desktop, plus the phone if the setting is on. */
export async function defaultDevices(repoId: number): Promise<RunDevice[]> {
  const mobile = await repoMobileDevice(repoId);
  return mobile ? ["desktop", mobile] : ["desktop"];
}

/** The checkbox state is read from the comment: "- [x] Run test" / "- [x] Skip". */
export function parseCheckboxes(body: string): { run: boolean; skip: boolean } {
  return {
    run: /^- \[[xX]\] (?:Run test\b|Testi çalıştır)/m.test(body),
    skip: /^- \[[xX]\] (?:Skip\b|Atla\b)/m.test(body),
  };
}

export type ExpireReason = "new_commit" | "closed";

/** The approval rule text for the installation's team (the default text without a team). */
async function approverRuleFor(
  installationId: number,
  l: Lang = "en",
): Promise<string | undefined> {
  const team = await teamOfInstallation(installationId).catch(() => null);
  return team ? approverRuleText(team.policy, l) : undefined;
}

/** The PR comment text for each approval state. */
export function renderApprovalComment(
  a: Approval,
  reason?: ExpireReason,
  /** Who can approve (the team's setting, teams/approval-gate.ts); the default text if not given. */
  approverRule?: string,
  /** The project's report language (i18n.ts) */
  l: Lang = "en",
): string {
  if (l === "tr") return renderApprovalCommentTr(a, reason, approverRule);
  const lines = [`<!-- detectline:approval:${a.id} -->`, "### Detectline", ""];
  const sha = `\`${shortSha(a.headSha)}\``;
  const quote =
    a.trigger === "comment" && a.instructions !== DEFAULT_FLOW.instructions
      ? ["", ...a.instructions.split("\n").map((l) => `> ${l}`)]
      : [];
  const devices = devicesOf(a);
  const total = totalEstimate(a);
  // With a single desktop run the text stays as before
  const where =
    devices.length === 1 && devices[0] === "desktop"
      ? ""
      : ` It runs ${devicesText(devices)}${devices.length > 1 ? ` (${devices.length} test runs, ${usd(a.estimateUsd)} each)` : ""}.`;
  // Models other than Haiku are named
  const tier = tierOf(a.modelTier);
  const modelText = tier === "haiku" ? "" : ` Model: ${MODEL_LABEL[tier]}.`;

  switch (a.status) {
    case "pending":
      lines.push(
        `The preview for ${sha} is ready: ${a.previewUrl}`,
        ...quote,
        "",
        `**Estimated Anthropic API cost: ${usd(total)}** (billed to your own key).${where}${modelText}`,
        "",
        "- [ ] Run test",
        "- [ ] Skip",
        "",
        `Tick one box, or use the buttons on the **${APPROVAL_CHECK_NAME}** check. ${
          approverRule ?? "Only people with write access to this repository can approve."
        }`,
      );
      break;
    case "waiting_preview":
      lines.push(
        `Waiting for the preview of ${sha}. I'll ask for approval here as soon as it's deployed.`,
        ...quote,
      );
      break;
    case "approved":
      lines.push(
        `${a.autoApproved ? `Started automatically for @${a.decidedBy}: the estimate is within the project's auto-run limit.` : `Approved by @${a.decidedBy}.`} Testing ${sha} on ${a.previewUrl} (estimate ${usd(total)}).${where}${modelText}`,
        ...quote,
      );
      break;
    case "skipped":
      lines.push(`Skipped by @${a.decidedBy}. ${sha} was not tested.`);
      break;
    case "expired":
      lines.push(
        reason === "closed"
          ? `The pull request was closed, so ${sha} was not tested.`
          : `A newer commit was pushed, so ${sha} was not tested.`,
      );
      break;
  }
  return lines.join("\n");
}

/** The Turkish approval comment (same structure and checkboxes; parseCheckboxes reads both languages). */
function renderApprovalCommentTr(
  a: Approval,
  reason?: ExpireReason,
  approverRule?: string,
): string {
  const lines = [`<!-- detectline:approval:${a.id} -->`, "### Detectline", ""];
  const sha = `\`${shortSha(a.headSha)}\``;
  const quote =
    a.trigger === "comment" && a.instructions !== DEFAULT_FLOW.instructions
      ? ["", ...a.instructions.split("\n").map((l) => `> ${l}`)]
      : [];
  const devices = devicesOf(a);
  const total = totalEstimate(a);
  const where =
    devices.length === 1 && devices[0] === "desktop"
      ? ""
      : ` Test ${devicesText(devices, "tr")} yapılır${devices.length > 1 ? ` (${devices.length} test, her biri ${usd(a.estimateUsd)})` : ""}.`;
  const tier = tierOf(a.modelTier);
  const modelText = tier === "haiku" ? "" : ` Model: ${MODEL_LABEL[tier]}.`;
  switch (a.status) {
    case "pending":
      lines.push(
        `${sha} için preview hazır: ${a.previewUrl}`,
        ...quote,
        "",
        `**Tahmini Anthropic API maliyeti: ${usd(total)}** (kendi anahtarınızdan ödenir).${where}${modelText}`,
        "",
        "- [ ] Testi çalıştır",
        "- [ ] Atla",
        "",
        `Bir kutucuğu işaretleyin ya da **${APPROVAL_CHECK_NAME}** check'indeki butonları kullanın. ${
          approverRule ?? "Yalnızca bu repoda yazma yetkisi olanlar onaylayabilir."
        }`,
      );
      break;
    case "waiting_preview":
      lines.push(
        `${sha} için preview bekleniyor. Yayına girer girmez burada onay isteyeceğim.`,
        ...quote,
      );
      break;
    case "approved":
      lines.push(
        `${a.autoApproved ? `@${a.decidedBy} için otomatik başladı: tahmin, projenin otomatik çalıştırma sınırı içinde.` : `@${a.decidedBy} onayladı.`} ${sha}, ${a.previewUrl} adresinde test ediliyor (tahmini ${usd(total)}).${where}${modelText}`,
        ...quote,
      );
      break;
    case "skipped":
      lines.push(`@${a.decidedBy} atladı. ${sha} test edilmedi.`);
      break;
    case "expired":
      lines.push(
        reason === "closed"
          ? `Pull request kapatıldı, bu yüzden ${sha} test edilmedi.`
          : `Daha yeni bir commit geldi, bu yüzden ${sha} test edilmedi.`,
      );
      break;
  }
  return lines.join("\n");
}

/** Conclusion and title of the "Detectline approval" check for a decision. */
function checkOutput(a: Approval, reason?: ExpireReason, l: Lang = "en") {
  if (l === "tr") {
    switch (a.status) {
      case "approved":
        return {
          conclusion: "success" as const,
          title: a.autoApproved ? "Otomatik başladı" : `${a.decidedBy} onayladı`,
          summary: `Test onaylandı (tahmini ${usd(totalEstimate(a))}).`,
        };
      case "skipped":
        return {
          conclusion: "skipped" as const,
          title: `${a.decidedBy} atladı`,
          summary: "Bu commit test edilmedi.",
        };
      default:
        return {
          conclusion: "skipped" as const,
          title: reason === "closed" ? "Pull request kapatıldı" : "Yeni bir commit geldi",
          summary: "Bu commit test edilmedi.",
        };
    }
  }
  switch (a.status) {
    case "approved":
      return {
        conclusion: "success" as const,
        title: a.autoApproved ? "Started automatically" : `Approved by ${a.decidedBy}`,
        summary: `The test run was approved (estimate ${usd(totalEstimate(a))}).`,
      };
    case "skipped":
      return {
        conclusion: "skipped" as const,
        title: `Skipped by ${a.decidedBy}`,
        summary: "This commit was not tested.",
      };
    default:
      return {
        conclusion: "skipped" as const,
        title: reason === "closed" ? "Pull request closed" : "Superseded by a newer commit",
        summary: "This commit was not tested.",
      };
  }
}

const prUrl = (a: Approval) => `https://github.com/${a.repoFullName}/pull/${a.prNumber}`;

/**
 * Sends the approval comment and check. Doesn't resend what was already sent (comment_id /
 * check_run_id set), so it's safe to call again if the event repeats. If two calls for the same
 * approval arrive at once, an advisory lock makes the second wait.
 */
export async function postApprovalPrompt(approvalId: string): Promise<Approval | null> {
  // A send error shouldn't roll back the transaction: if the comment went out its id must be saved,
  // or a retry opens a second comment. The error is thrown after the transaction ends.
  let failure: unknown = null;
  // Whether the approval buttons were sent for the first time in this call (post to Slack once)
  let announced = false;
  const result = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`approval:${approvalId}`}))`);
    const [a] = await tx.select().from(approvals).where(eq(approvals.id, approvalId));
    if (!a || (a.status !== "pending" && a.status !== "waiting_preview")) return a ?? null;

    // Everything was already sent (second deployment to the same commit, etc.)
    const needsCheck = a.status === "pending" && !a.checkRunId;
    if (a.commentId && !needsCheck) return a;

    const gh = await installationOctokit(a.installationId);
    const { owner, repo } = splitRepo(a.repoFullName);
    let commentId = a.commentId;
    let checkRunId = a.checkRunId;

    try {
      const l = await reportLanguageOf(a.repoId).catch(() => "en" as const);
      const body = renderApprovalComment(
        a,
        undefined,
        await approverRuleFor(a.installationId, l),
        l,
      );
      if (commentId) {
        // The comment is updated on waiting_preview -> pending (or if the check couldn't be sent)
        await gh.request("PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}", {
          owner,
          repo,
          comment_id: commentId,
          body,
        });
      } else {
        const res = await gh.request("POST /repos/{owner}/{repo}/issues/{issue_number}/comments", {
          owner,
          repo,
          issue_number: a.prNumber,
          body,
        });
        commentId = Number(res.data.id);
      }

      // The check only when the preview is ready: pressing a button must be able to start a run right away
      if (needsCheck) {
        const res = await gh.request("POST /repos/{owner}/{repo}/check-runs", {
          owner,
          repo,
          name: APPROVAL_CHECK_NAME,
          head_sha: a.headSha,
          external_id: a.id,
          details_url: prUrl(a),
          status: "completed",
          conclusion: "action_required",
          output:
            l === "tr"
              ? {
                  title: `Testi onaylayın (${usd(totalEstimate(a))})`,
                  summary:
                    `Preview hazır: ${a.previewUrl}\n\n` +
                    `Tahmini API maliyeti: ${usd(totalEstimate(a))}. Başlatmak için **Testi çalıştır**, geçmek için **Atla**. ` +
                    "Yalnızca bu repoda yazma yetkisi olanlar onaylayabilir.",
                }
              : {
                  title: `Approve the test run (${usd(totalEstimate(a))})`,
                  summary:
                    `The preview is ready: ${a.previewUrl}\n\n` +
                    `Estimated API cost: ${usd(totalEstimate(a))}. Choose **Run test** to start, or **Skip**. ` +
                    "Only people with write access to this repository can approve.",
                },
          // GitHub limits: label <= 20, description <= 40, identifier <= 20 characters
          actions: [
            {
              label: l === "tr" ? "Testi çalıştır" : "Run test",
              description:
                l === "tr"
                  ? `Bu preview'ı test et (~${usd(totalEstimate(a))})`
                  : `Test this preview (~${usd(totalEstimate(a))})`,
              identifier: "approve",
            },
            {
              label: l === "tr" ? "Atla" : "Skip",
              description: l === "tr" ? "Bu commit'i test etme" : "Don't test this commit",
              identifier: "skip",
            },
          ],
        });
        checkRunId = Number(res.data.id);
        announced = true;
      }
    } catch (err) {
      failure = err;
    }

    const [updated] = await tx
      .update(approvals)
      .set({ commentId, checkRunId, updatedAt: new Date() })
      .where(eq(approvals.id, a.id))
      .returning();
    return updated!;
  });
  if (failure) throw failure;

  // The approval buttons are ready: post to the repository's Slack channel too (if enabled). Its errors don't affect the approval
  if (announced && result?.status === "pending") {
    void notifyApprovalOnSlack({
      id: result.id,
      repoId: result.repoId,
      repo: result.repoFullName,
      prNumber: result.prNumber,
      previewUrl: result.previewUrl,
      estimateUsd: totalEstimate(result),
    }).catch((err: unknown) => console.error("[approvals] couldn't post the approval request to Slack", err));
  }

  // The request may have expired or been decided while sending (expireApprovals and decisions
  // don't wait for this lock): if so, bring the question just sent up to date.
  if (result && (result.status === "pending" || result.status === "waiting_preview")) {
    const [now] = await db.select().from(approvals).where(eq(approvals.id, result.id));
    if (now && now.status !== "pending" && now.status !== "waiting_preview") {
      await syncApprovalOnGithub(now);
      return now;
    }
  }
  return result;
}

/**
 * Updates the approval's comment and check to its current state (decision or expiry).
 * For an approval still waiting, only the comment is rewritten (a box ticked by someone without
 * permission is unticked); the check is left alone and keeps its buttons.
 */
export async function syncApprovalOnGithub(a: Approval, reason?: ExpireReason): Promise<void> {
  const gh = await installationOctokit(a.installationId);
  const { owner, repo } = splitRepo(a.repoFullName);
  const l = await reportLanguageOf(a.repoId).catch(() => "en" as const);
  if (a.commentId) {
    await gh.request("PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}", {
      owner,
      repo,
      comment_id: a.commentId,
      body: renderApprovalComment(a, reason, await approverRuleFor(a.installationId, l), l),
    });
  }
  const decided = a.status !== "pending" && a.status !== "waiting_preview";
  if (a.checkRunId && decided) {
    const out = checkOutput(a, reason, l);
    await gh.request("PATCH /repos/{owner}/{repo}/check-runs/{check_run_id}", {
      owner,
      repo,
      check_run_id: a.checkRunId,
      status: "completed",
      conclusion: out.conclusion,
      output: { title: out.title, summary: out.summary },
      actions: [],
    });
  }
}

/**
 * Expires the PR's waiting approvals. With keepSha, that commit's approvals stay
 * (when a new commit arrives the old ones expire and the new one stays).
 */
export async function expireApprovals(
  repoId: number,
  prNumber: number,
  reason: ExpireReason,
  keepSha?: string,
): Promise<Approval[]> {
  const expired = await db
    .update(approvals)
    .set({ status: "expired", updatedAt: new Date() })
    .where(
      and(
        eq(approvals.repoId, repoId),
        eq(approvals.prNumber, prNumber),
        inArray(approvals.status, ["pending", "waiting_preview"]),
        keepSha ? ne(approvals.headSha, keepSha) : undefined,
      ),
    )
    .returning();
  for (const a of expired) await syncApprovalOnGithub(a, reason);
  return expired;
}

export interface PrContext {
  installationId: number;
  repoId: number;
  repoFullName: string;
  prNumber: number;
  headSha: string;
}

/**
 * Preview ready: creates an automatic approval request for this commit if there is none and posts it.
 * Called again for the same commit it doesn't open a new request; it retries if the first wasn't sent.
 */
export async function ensureAutoApproval(
  pr: PrContext,
  previewUrl: string,
): Promise<Approval | null> {
  const [inserted] = await db
    .insert(approvals)
    .values({
      ...pr,
      previewUrl,
      flowName: DEFAULT_FLOW.name,
      instructions: DEFAULT_FLOW.instructions,
      ...(await approvalPricing(pr.repoId)),
      devices: await defaultDevices(pr.repoId),
      status: "pending",
      trigger: "auto",
    })
    .onConflictDoNothing({
      target: [approvals.repoId, approvals.prNumber, approvals.headSha],
      where: sql`${approvals.trigger} = 'auto'`,
    })
    .returning();

  const id =
    inserted?.id ??
    (
      await db
        .select({ id: approvals.id })
        .from(approvals)
        .where(
          and(
            eq(approvals.repoId, pr.repoId),
            eq(approvals.prNumber, pr.prNumber),
            eq(approvals.headSha, pr.headSha),
            eq(approvals.trigger, "auto"),
          ),
        )
    )[0]?.id;
  return id ? postApprovalPrompt(id) : null;
}

/** When the preview arrives, turns "waiting_preview" requests into "pending" and sends the approval question. */
export async function resumeWaitingApprovals(pr: PrContext, previewUrl: string) {
  const rows = await db
    .update(approvals)
    .set({ status: "pending", previewUrl, updatedAt: new Date() })
    .where(
      and(
        eq(approvals.repoId, pr.repoId),
        eq(approvals.prNumber, pr.prNumber),
        eq(approvals.headSha, pr.headSha),
        eq(approvals.status, "waiting_preview"),
      ),
    )
    .returning({ id: approvals.id });
  const out: Approval[] = [];
  for (const r of rows) {
    const a = await postApprovalPrompt(r.id);
    if (a) out.push(a);
  }
  return out;
}
