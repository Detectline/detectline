/**
 * Feedback from the result comment on the PR: the "False alarm" checkboxes.
 *
 * The result comment carries one checkbox per problem found in the test (run-report.ts). If someone
 * who passes the same rule as approvals (write access + membership per the team's setting) ticks it,
 * the problem becomes "dismissed": never reopened, not checked again, and given to the agent as
 * "this was reported but isn't a bug". Unticking undoes it.
 */
import { lang, reportLanguageOf, type Lang } from "../i18n";
import type { FastifyBaseLogger } from "fastify";
import { setBugStatus } from "../runs/bug-memory";
import { env } from "../env";
import { githubApp, installationOctokit, isAllowedInstallation } from "./app";
import { canWrite } from "./decisions";
import { FALSE_ALARM_MARK } from "./run-report";
import { approvalGate } from "../teams/approval-gate";
import { memberForGithubId, teamOfInstallation } from "../teams/github-identity";

const LINE_RE = new RegExp(
  `^- \\[([ xX])\\] (?:False alarm|Yanlış alarm):.*<!-- ${FALSE_ALARM_MARK}([0-9a-f-]{36}) -->`,
  "gm",
);

/** Checkboxes in the comment: problem id -> ticked */
export function parseFalseAlarms(body: string): Map<string, boolean> {
  const out = new Map<string, boolean>();
  for (const m of body.matchAll(LINE_RE)) out.set(m[2]!, m[1] !== " ");
  return out;
}

export function registerFeedbackHandlers(log: FastifyBaseLogger) {
  const gh = githubApp;
  if (!gh) return;
  const appId = Number(env.github.appId);

  gh.webhooks.on("issue_comment.edited", async ({ payload }) => {
    if (!isAllowedInstallation(payload.installation?.id)) return;
    const { comment, sender, changes, repository } = payload;
    if (sender.type === "Bot") return;
    if (comment.performed_via_github_app?.id !== appId) return;
    if (!comment.body.includes(FALSE_ALARM_MARK)) return;

    const now = parseFalseAlarms(comment.body);
    const before = parseFalseAlarms(changes.body?.from ?? "");
    const changed = [...now].filter(([id, ticked]) => before.get(id) !== ticked);
    if (!changed.length) return;

    const octokit = await installationOctokit(payload.installation!.id);
    // The same rule as approvals (teams/approval-gate.ts): write access + membership per the team's setting
    const hasWrite = await canWrite(octokit, repository.full_name, sender.login);
    const team = await teamOfInstallation(payload.installation!.id);
    const member = team && hasWrite ? await memberForGithubId(team.teamId, sender.id) : null;
    const gate = approvalGate({
      hasWrite,
      actorIsBot: sender.type === "Bot",
      isMember: Boolean(member),
      policy: team?.policy ?? "anyone",
      untrustedPr: false,
    });
    if (!gate.ok) {
      log.info({ actor: sender.login, reason: gate.reason }, "Unauthorized false-alarm mark");
      return;
    }
    for (const [id, ticked] of changed) {
      const bug = await setBugStatus(
        repository.id,
        id,
        ticked ? "dismissed" : "open",
        `github:${sender.login}`,
      );
      log.info(
        { bug: id, ticked, actor: sender.login, ok: Boolean(bug) },
        "False-alarm feedback",
      );
      // The problem had reproduced in an independent retry: most likely real. The mark stays, but a
      // warning is posted on the PR and the mark isn't used for training (runs/dismissals.ts)
      if (ticked && bug?.dismissedDespiteRepro) {
        const l = await reportLanguageOf(repository.id).catch(() => "en" as const);
        const [owner, repo] = repository.full_name.split("/");
        await octokit
          .request("POST /repos/{owner}/{repo}/issues/{issue_number}/comments", {
            owner: owner!,
            repo: repo!,
            issue_number: payload.issue.number,
            body: reproducedDismissalWarning(bug, sender.login, l),
          })
          .catch((err) => log.warn({ err, bug: id }, "Couldn't post the false-alarm warning"));
      }
    }
  });
}

/** The warning posted on the PR when a reproduced problem is marked a false alarm. */
export function reproducedDismissalWarning(
  bug: { target: string; page: string },
  login: string,
  l: Lang = "en",
): string {
  const target = bug.target.replace(/[`\r\n]/g, " ").slice(0, 120);
  const page = bug.page.replace(/[`\r\n]/g, " ").slice(0, 120);
  return lang(l)(
    `⚠️ @${login} marked **${target}** on \`${page}\` as a false alarm, but this check also failed in Detectline's independent re-run, so it is likely a real bug. It stays marked as a false alarm and won't be reported again on this project for 30 days. If that was a mistake, untick the box.`,
    `⚠️ @${login}, \`${page}\` sayfasındaki **${target}** kontrolünü yanlış alarm olarak işaretledi, ama bu kontrol Detectline'ın bağımsız tekrar denemesinde de kaldı; büyük ihtimalle gerçek bir hata. İşaret duruyor ve 30 gün boyunca bu projede tekrar bildirilmeyecek. Yanlışlıkla işaretlediysen kutuyu kaldır.`,
  );
}
