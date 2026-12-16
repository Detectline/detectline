/**
 * PR detection: opens an approval request when the preview is ready.
 *
 *   deployment_status (success)   the preview URL is in environment_url. The commit's open PR is
 *                                 found and an approval request opens.
 *   pull_request opened / reopened / ready_for_review / synchronize
 *                                 Waiting requests for old commits expire. If the preview was
 *                                 ready before the PR (deployment_status was missed) existing
 *                                 deployments are checked.
 *   status (success, Vercel/Netlify)  when deployment events are off: the commit status or the
 *                                 "Visit Preview" link in the Vercel bot's PR comment
 *   issue_comment (vercel[bot], cloudflare-workers-and-pages[bot])
 *                                 the same check when the bot comment says "Ready" / "Deploy successful"
 *                                 (Render opens a GitHub deployment: deployment_status is enough)
 *   pull_request closed           waiting requests expire.
 *
 * If auto-approve is on for the project (auto-approve.ts) the request is approved right away on
 * behalf of the member who opened the PR.
 *
 * Production deployments, draft PRs and installations not on the allowlist are skipped.
 */
import { dropPrNotes, promotePrNotes } from "../runs/project-notes";
import { dropPrPages, promotePrPages } from "../runs/app-map";
import { dropPrBugs, markPrBugsInMain } from "../runs/bug-memory";
import type { FastifyBaseLogger } from "fastify";
import { assertPublicUrl, UnsafeUrlError } from "@detectline/shared/net";
import {
  githubApp,
  installationOctokit,
  isAllowedInstallation,
  type InstallationOctokit,
} from "./app";
import {
  findPreviewForSha,
  isCloudflareBot,
  isProductionDeployment,
  parseCloudflareComment,
  parseVercelComment,
  VERCEL_BOT,
} from "./preview-sources";
import {
  ensureAutoApproval,
  expireApprovals,
  resumeWaitingApprovals,
  splitRepo,
  type PrContext,
} from "./approvals";
import { maybeAutoApprove } from "./auto-approve";

/** null if the preview URL isn't a public http(s) address. */
export async function safePreviewUrl(url: string | null | undefined, log: FastifyBaseLogger) {
  if (!url) return null;
  try {
    await assertPublicUrl(url);
    return url;
  } catch (err) {
    if (err instanceof UnsafeUrlError) {
      log.warn({ url, reason: err.message }, "Preview URL rejected");
      return null;
    }
    throw err;
  }
}

interface OpenPr {
  number: number;
  draft?: boolean;
  head: { sha: string };
}

/** The open PR whose head is this commit (or null). Deployments of an older commit are skipped. */
async function openPrForSha(gh: InstallationOctokit, fullName: string, sha: string) {
  const { owner, repo } = splitRepo(fullName);
  const res = await gh.request("GET /repos/{owner}/{repo}/commits/{commit_sha}/pulls", {
    owner,
    repo,
    commit_sha: sha,
  });
  const prs = res.data as unknown as (OpenPr & { state: string })[];
  return prs.find((p) => p.state === "open" && p.head.sha === sha) ?? null;
}

/**
 * Checks whether a ready preview exists for the PR's head commit; if so, opens the approval request.
 * Called from status and Vercel bot comment events (when deployment events are off).
 */
async function checkPrForPreview(
  installationId: number,
  repository: { id: number; full_name: string },
  pr: { number: number; draft?: boolean; state?: string; head: { sha: string } },
  log: FastifyBaseLogger,
) {
  if (pr.draft || (pr.state && pr.state !== "open")) return;
  const octokit = await installationOctokit(installationId);
  const previewUrl = await safePreviewUrl(
    await findPreviewForSha(octokit, repository.full_name, pr.head.sha, pr.number),
    log,
  );
  if (!previewUrl) return;
  await onPreviewReady(
    {
      installationId,
      repoId: repository.id,
      repoFullName: repository.full_name,
      prNumber: pr.number,
      headSha: pr.head.sha,
    },
    previewUrl,
    log,
  );
}

export { findPreviewForSha, isProductionDeployment, parseVercelComment };

/**
 * The commit's preview is ready. If there are requests made with @detectline waiting for the
 * preview, they continue and no separate automatic request opens for the same commit; otherwise an automatic request opens.
 */
async function onPreviewReady(ctx: PrContext, previewUrl: string, log: FastifyBaseLogger) {
  const resumed = await resumeWaitingApprovals(ctx, previewUrl);
  if (resumed.length) {
    log.info({ approvals: resumed.map((r) => r.id), pr: ctx.prNumber }, "Waiting request resumed");
    return;
  }
  const a = await ensureAutoApproval(ctx, previewUrl);
  log.info({ approval: a?.id, repo: ctx.repoFullName, pr: ctx.prNumber }, "Approval request");
  // If auto-approve is on and the conditions hold, it starts without waiting for anyone
  if (a) {
    await maybeAutoApprove(a, log).catch((err: unknown) =>
      log.error({ err, approval: a.id }, "Couldn't try auto-approval"),
    );
  }
}

/**
 * Wires up GitHub events: opens an approval request when the preview is ready (deployment_status
 * success); invalidates waiting approvals when a new commit arrives or the PR closes. When a PR
 * closes, the project notes learned on it are activated or deleted depending on the merge.
 */
export function registerPrDetectionHandlers(log: FastifyBaseLogger) {
  const gh = githubApp;
  if (!gh) return;

  gh.webhooks.on("deployment_status", async ({ payload }) => {
    const installationId = payload.installation?.id;
    if (!isAllowedInstallation(installationId)) return;
    const { deployment, deployment_status: status, repository } = payload;
    if (status.state !== "success") return;
    if (isProductionDeployment(deployment)) return;

    const previewUrl = await safePreviewUrl(status.environment_url || status.target_url, log);
    if (!previewUrl) return;

    const octokit = await installationOctokit(installationId!);
    const pr = await openPrForSha(octokit, repository.full_name, deployment.sha);
    if (!pr || pr.draft) return;

    const ctx: PrContext = {
      installationId: installationId!,
      repoId: repository.id,
      repoFullName: repository.full_name,
      prNumber: pr.number,
      headSha: deployment.sha,
    };
    await onPreviewReady(ctx, previewUrl, log);
  });

  gh.webhooks.on(
    [
      "pull_request.opened",
      "pull_request.reopened",
      "pull_request.ready_for_review",
      "pull_request.synchronize",
    ],
    async ({ payload }) => {
      const installationId = payload.installation?.id;
      if (!isAllowedInstallation(installationId)) return;
      const { pull_request: pr, repository } = payload;

      // New commit: waiting requests for old commits are no longer valid
      await expireApprovals(repository.id, pr.number, "new_commit", pr.head.sha);
      if (pr.draft) return;

      // The preview may have been ready before this event (or deployment_status was missed)
      const octokit = await installationOctokit(installationId!);
      const previewUrl = await safePreviewUrl(
        await findPreviewForSha(octokit, repository.full_name, pr.head.sha, pr.number),
        log,
      );
      if (!previewUrl) return;

      const ctx: PrContext = {
        installationId: installationId!,
        repoId: repository.id,
        repoFullName: repository.full_name,
        prNumber: pr.number,
        headSha: pr.head.sha,
      };
      await onPreviewReady(ctx, previewUrl, log);
    },
  );

  // When deployment events are off: when the Vercel/Netlify commit status succeeds
  // (the GitHub App needs the "Commit statuses: read" permission and the "Status" event)
  gh.webhooks.on("status", async ({ payload }) => {
    const installationId = payload.installation?.id;
    if (!isAllowedInstallation(installationId)) return;
    if (payload.state !== "success" || !/vercel|netlify/i.test(payload.context)) return;
    const octokit = await installationOctokit(installationId!);
    const pr = await openPrForSha(octokit, payload.repository.full_name, payload.sha);
    if (!pr) return;
    await checkPrForPreview(installationId!, payload.repository, pr, log);
  });

  // When the Vercel / Cloudflare bot updates its PR comment as ready (no extra permission needed)
  gh.webhooks.on(["issue_comment.created", "issue_comment.edited"], async ({ payload }) => {
    const installationId = payload.installation?.id;
    if (!isAllowedInstallation(installationId)) return;
    if (!payload.issue.pull_request) return;
    const login = payload.comment.user?.login;
    const body = payload.comment.body ?? "";
    // When the Vercel or Cloudflare (Pages / Workers) bot writes its comment as "ready"
    const ready =
      login === VERCEL_BOT
        ? parseVercelComment(body)
        : isCloudflareBot(login)
          ? parseCloudflareComment(body)
          : null;
    if (!ready) return;
    const octokit = await installationOctokit(installationId!);
    const { owner, repo } = splitRepo(payload.repository.full_name);
    const res = await octokit.request("GET /repos/{owner}/{repo}/pulls/{pull_number}", {
      owner,
      repo,
      pull_number: payload.issue.number,
    });
    const pr = res.data as unknown as OpenPr & { state: string };
    await checkPrForPreview(installationId!, payload.repository, pr, log);
  });

  gh.webhooks.on("pull_request.closed", async ({ payload }) => {
    if (!isAllowedInstallation(payload.installation?.id)) return;
    const { repository, pull_request: pr } = payload;
    await expireApprovals(repository.id, pr.number, "closed");

    // Pending notes learned on this PR: repository-wide if it merged, deleted if it closed
    // without merging (runs/project-notes.ts)
    try {
      if (pr.merged) {
        const n =
          (await promotePrNotes(repository.id, pr.number)) +
          (await promotePrPages(repository.id, pr.number)) +
          (await markPrBugsInMain(repository.id, pr.number));
        if (n)
          log.info({ repo: repository.full_name, pr: pr.number, notes: n }, "PR notes activated");
      } else {
        const n =
          (await dropPrNotes(repository.id, pr.number)) +
          (await dropPrPages(repository.id, pr.number)) +
          (await dropPrBugs(repository.id, pr.number));
        if (n)
          log.info({ repo: repository.full_name, pr: pr.number, notes: n }, "PR notes deleted");
      }
    } catch (err) {
      log.error({ err, pr: pr.number }, "Couldn't update PR notes");
    }
  });
}
