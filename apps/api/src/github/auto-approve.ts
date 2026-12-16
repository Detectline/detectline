/**
 * Auto-approve: if on for the project (repo_settings.auto_approve_max_usd), the approval request
 * opened when the preview is ready is approved on behalf of the PR author without anyone ticking
 * the box. Conditions:
 *
 * - The request is automatic (preview ready); ones requested with "@detectline" don't use this
 * - The total estimate (all devices) is under the limit
 * - The PR author is a human with write access to the repository and a member of the Detectline
 *   team; fork and bot PRs always need manual approval (approval-gate.ts)
 *
 * The approval goes through decide(): the team's and the person's monthly limits apply as usual.
 * If the conditions don't hold nothing is written; the request waits for approval on the PR as usual.
 */
import { eq } from "drizzle-orm";
import type { FastifyBaseLogger } from "fastify";
import { db } from "../db/client";
import { repoSettings } from "../db/schema";
import { installationOctokit } from "./app";
import type { Approval } from "./approvals";
import { autoApproveCheck } from "./auto-approve-rules";
import { decide, getPr, judge, type Actor } from "./decisions";

/** Approves the request on behalf of the member who opened the PR if the conditions hold. true if approved. */
export async function maybeAutoApprove(a: Approval, log: FastifyBaseLogger): Promise<boolean> {
  const [settings] = await db
    .select({ max: repoSettings.autoApproveMaxUsd })
    .from(repoSettings)
    .where(eq(repoSettings.repoId, a.repoId));
  const first = autoApproveCheck(a, settings?.max);
  if (!first.ok) return false;

  const gh = await installationOctokit(a.installationId);
  const pr = await getPr(gh, a.repoFullName, a.prNumber);
  const author = pr.user;
  if (!author?.login || typeof author.id !== "number" || author.type === "Bot") {
    log.info({ approval: a.id }, "No auto-approval: the PR author isn't a person");
    return false;
  }
  if (pr.state !== "open" || pr.head.sha !== a.headSha) return false;
  const actor: Actor = { login: author.login, id: author.id, type: author.type };
  const verdict = await judge(gh, a, actor, pr);
  // Must be a team member: the cost is attributed to them and counts toward their monthly limit
  if (!verdict.gate.ok || !verdict.userId) {
    log.info(
      { approval: a.id, author: author.login, member: Boolean(verdict.userId) },
      "No auto-approval: the PR author can't approve",
    );
    return false;
  }
  await decide(a.id, "approve", actor, log, { auto: true });
  return true;
}
