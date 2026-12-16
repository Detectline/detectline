/**
 * "Problem found" notifications: when a test finds a problem (failure), a short message goes to the
 * Slack, Discord and Microsoft Teams channels (webhooks) and the account's email, depending on the
 * repository's settings. Passing, cancelled and tests that ended in an error on our side aren't reported.
 *
 * Webhook URLs are stored encrypted (secrets.ts) and only that service's addresses are accepted
 * (hooks.slack.com, discord.com, Power Automate / Logic Apps for Teams): so a user can't enter
 * another address and make our server call the internal network (SSRF). Text from the page can't
 * mention anyone: < > are escaped on Slack, mentions are off on Discord.
 */
import { isLang, lang, type Lang } from "./i18n";
import { and, eq } from "drizzle-orm";
import { DEVICE_LABEL, RunDevice } from "@detectline/shared";
import { user } from "./db/auth-schema";
import { db } from "./db/client";
import { repoSettings, teamMembers, type runs } from "./db/schema";
import { env } from "./env";
import { sendRunAlertEmail } from "./mailer";
import { decryptSecret } from "./secrets";

type Run = typeof runs.$inferSelect;

export const slackContext = (repoId: number) => `slack_webhook:${repoId}`;
export const chatContext = (channel: ChatChannel, repoId: number) => `${channel}_webhook:${repoId}`;

export const CHAT_CHANNELS = ["discord", "teams"] as const;
export type ChatChannel = (typeof CHAT_CHANNELS)[number];

/** Discord webhook URL: https://discord.com/api/webhooks/<id>/<token> */
export const DISCORD_WEBHOOK_RE =
  /^https:\/\/(?:(?:canary|ptb)\.)?discord(?:app)?\.com\/api\/webhooks\/\d{5,30}\/[A-Za-z0-9_-]{20,200}$/;
/**
 * Microsoft Teams: the URL of the "Post to a channel when a webhook request is received" flow in the
 * channel's Workflows menu (Logic Apps or Power Platform), or a legacy Incoming Webhook.
 */
export const TEAMS_WEBHOOK_RE =
  /^https:\/\/(?:[a-z0-9-]+\.)+(?:logic\.azure\.com|powerplatform\.com|webhook\.office\.com)(?::443)?\/[A-Za-z0-9/_.%=&?:-]{10,2000}$/;

export const CHAT_WEBHOOK_RE: Record<ChatChannel, RegExp> = {
  discord: DISCORD_WEBHOOK_RE,
  teams: TEAMS_WEBHOOK_RE,
};

/** Slack Incoming Webhook URL: https://hooks.slack.com/services/T…/B…/… */
export const SLACK_WEBHOOK_RE = /^https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9_/-]{20,200}$/;

const MAX_BUGS = 5;

export interface AlertBug {
  target: string;
  page: string;
}

export interface RunAlert {
  repo: string;
  prNumber: number | null;
  device: string;
  summary: string | null;
  bugs: AlertBug[];
  runUrl: string;
  prUrl: string | null;
  /** The project's report language (i18n.ts); English if none */
  lang?: Lang;
}

export function buildAlert(
  run: Run,
  summary: string | null,
  bugs: AlertBug[],
  l: Lang = "en",
): RunAlert {
  const d = RunDevice.safeParse(run.device);
  return {
    repo: run.repoFullName ?? "your project",
    prNumber: run.prNumber,
    device: d.success && d.data !== "desktop" ? DEVICE_LABEL[d.data] : "",
    summary,
    bugs: bugs.slice(0, MAX_BUGS),
    runUrl: `${env.webOrigin}/dashboard/runs/${run.id}`,
    prUrl:
      run.repoFullName && run.prNumber
        ? `https://github.com/${run.repoFullName}/pull/${run.prNumber}`
        : null,
    lang: l,
  };
}

const t = (a: RunAlert) => lang(a.lang ?? "en");

const title = (a: RunAlert) => {
  const where = `${a.repo}${a.prNumber ? ` #${a.prNumber}` : ""}${a.device ? ` (${a.device})` : ""}`;
  return t(a)(`Detectline found problems in ${where}`, `Detectline ${where} içinde sorun buldu`);
};
const viewTest = (a: RunAlert) => t(a)("View the test", "Testi görüntüle");
const openPr = (a: RunAlert) => t(a)("Open the pull request", "Pull request'i aç");

// Slack format: & < > are escaped, so text from the page can't mention anyone (<!channel>)
const slackEscape = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** The Slack message text (mrkdwn). */
export function slackText(a: RunAlert): string {
  const lines = [`*${slackEscape(title(a))}*`];
  if (a.summary) lines.push(slackEscape(a.summary));
  for (const b of a.bugs) lines.push(`• ${slackEscape(b.target)} (${slackEscape(b.page)})`);
  const links = [`<${a.runUrl}|${viewTest(a)}>`];
  if (a.prUrl) links.push(`<${a.prUrl}|${openPr(a)}>`);
  lines.push(links.join(" · "));
  return lines.join("\n");
}

/** The email's subject and plain text. */
export function emailText(a: RunAlert): { subject: string; text: string } {
  const lines = [title(a), ""];
  if (a.summary) lines.push(a.summary, "");
  if (a.bugs.length) {
    lines.push(t(a)("Problems:", "Sorunlar:"));
    for (const b of a.bugs) lines.push(`- ${b.target} (${b.page})`);
    lines.push("");
  }
  lines.push(`${viewTest(a)}: ${a.runUrl}`);
  if (a.prUrl) lines.push(`Pull request: ${a.prUrl}`);
  lines.push(
    "",
    t(a)(
      "You get this email because notifications are on for this project in Detectline.",
      "Bu e-postayı, Detectline'da bu projenin bildirimleri açık olduğu için alıyorsunuz.",
    ),
  );
  return { subject: title(a).replace(/[\r\n]+/g, " "), text: lines.join("\n") };
}

// Discord and Teams (Adaptive Card) Markdown: text from the page shouldn't become formatting or links
const mdEscape = (s: string) => s.replace(/([\\`*_~|>[\]()#])/g, "\\$1");

/** Discord message (at most 2000 characters). Links in < > so no preview opens. */
export function discordText(a: RunAlert): string {
  const lines = [`**${title(a)}**`];
  if (a.summary) lines.push(mdEscape(a.summary));
  for (const b of a.bugs) lines.push(`• ${mdEscape(b.target)} (${mdEscape(b.page)})`);
  const links = [`[${viewTest(a)}](<${a.runUrl}>)`];
  if (a.prUrl) links.push(`[${openPr(a)}](<${a.prUrl}>)`);
  const tail = links.join(" · ");
  const body = lines.join("\n");
  return `${body.length + tail.length + 1 > 2000 ? `${body.slice(0, 1990 - tail.length)}…` : body}\n${tail}`;
}

/** Teams message: the Adaptive Card Workflows expects. */
export function teamsCard(a: RunAlert) {
  const text = (t: string, extra: Record<string, unknown> = {}) => ({
    type: "TextBlock",
    text: t,
    wrap: true,
    ...extra,
  });
  const links = [`[${viewTest(a)}](${a.runUrl})`];
  if (a.prUrl) links.push(`[${openPr(a)}](${a.prUrl})`);
  return {
    type: "message",
    attachments: [
      {
        contentType: "application/vnd.microsoft.card.adaptive",
        content: {
          $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
          type: "AdaptiveCard",
          version: "1.4",
          msteams: { width: "Full" },
          body: [
            text(title(a), { weight: "Bolder", size: "Medium" }),
            ...(a.summary ? [text(mdEscape(a.summary))] : []),
            ...a.bugs.map((b) => text(`• ${mdEscape(b.target)} (${mdEscape(b.page)})`)),
            text(links.join(" · ")),
          ],
        },
      },
    ],
  };
}

/** Connection test message: Discord text and Teams card. */
export function connectedText(repo: string): string {
  return `Detectline is connected. Problems found in ${repo} will be posted here.`;
}

/** Posts to a Discord or Teams webhook. No request is made if the URL doesn't match the pattern. */
export async function postToChat(
  channel: ChatChannel,
  url: string,
  message: { discord: string } | { teams: ReturnType<typeof teamsCard> } | { text: string },
  f: typeof fetch = fetch,
): Promise<void> {
  if (!CHAT_WEBHOOK_RE[channel].test(url)) throw new Error(`invalid ${channel} webhook address`);
  const body =
    channel === "discord"
      ? {
          content: "discord" in message ? message.discord : "text" in message ? message.text : "",
          // Text from the page shouldn't mention anyone (@everyone, @here, users, roles)
          allowed_mentions: { parse: [] },
        }
      : "teams" in message
        ? message.teams
        : {
            type: "message",
            attachments: [
              {
                contentType: "application/vnd.microsoft.card.adaptive",
                content: {
                  type: "AdaptiveCard",
                  version: "1.4",
                  body: [
                    {
                      type: "TextBlock",
                      text: "text" in message ? message.text : "",
                      wrap: true,
                    },
                  ],
                },
              },
            ],
          };
  const res = await f(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
    redirect: "error",
  });
  if (!res.ok) throw new Error(`${channel} answered ${res.status}`);
}

export async function postToSlack(url: string, text: string): Promise<void> {
  if (!SLACK_WEBHOOK_RE.test(url)) throw new Error("invalid Slack webhook address");
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text }),
    signal: AbortSignal.timeout(5000),
    redirect: "error",
  });
  if (!res.ok) throw new Error(`Slack answered ${res.status}`);
}

/** The repository's notification settings (webhooks decrypted). */
async function settingsOf(repoId: number) {
  const [s] = await db
    .select({
      slackEnc: repoSettings.slackWebhookEnc,
      discordEnc: repoSettings.discordWebhookEnc,
      teamsEnc: repoSettings.teamsWebhookEnc,
      notifyEmail: repoSettings.notifyEmail,
      slackApprovals: repoSettings.slackApprovals,
      reportLanguage: repoSettings.reportLanguage,
    })
    .from(repoSettings)
    .where(eq(repoSettings.repoId, repoId));
  if (!s)
    return {
      slackUrl: null,
      discordUrl: null,
      teamsUrl: null,
      notifyEmail: false,
      slackApprovals: false,
      lang: "en" as Lang,
    };
  const open = (enc: string | null, context: string) => {
    if (!enc) return null;
    try {
      return decryptSecret(enc, context);
    } catch {
      return null;
    }
  };
  return {
    slackUrl: open(s.slackEnc, slackContext(repoId)),
    discordUrl: open(s.discordEnc, chatContext("discord", repoId)),
    teamsUrl: open(s.teamsEnc, chatContext("teams", repoId)),
    notifyEmail: s.notifyEmail,
    slackApprovals: s.slackApprovals,
    lang: isLang(s.reportLanguage) ? s.reportLanguage : ("en" as Lang),
  };
}

export interface ApprovalAlert {
  id: string;
  repo: string;
  prNumber: number;
  previewUrl: string | null;
  estimateUsd: number;
}

/** Slack message for an approval request (mrkdwn): the approval link goes to the approval page in Detectline. */
export function approvalSlackText(a: ApprovalAlert, l: Lang = "en"): string {
  const tr = lang(l);
  const pr = `https://github.com/${a.repo}/pull/${a.prNumber}`;
  const name = slackEscape(`${a.repo} #${a.prNumber}`);
  const lines = [
    tr(`*${name} is ready to test*`, `*${name} teste hazır*`),
    `${tr("Estimated API cost", "Tahmini API maliyeti")}: $${a.estimateUsd.toFixed(2)}`,
  ];
  if (a.previewUrl) lines.push(`Preview: ${slackEscape(a.previewUrl)}`);
  lines.push(
    `<${env.webOrigin}/dashboard/approve/${a.id}|${tr("Approve in Detectline", "Detectline'da onayla")}> · <${pr}|${tr("Open the pull request", "Pull request'i aç")}>`,
  );
  return lines.join("\n");
}

/** An approval request opened: posts to the channel if the repository's Slack and approval messages are on. */
export async function notifyApprovalOnSlack(
  a: ApprovalAlert & { repoId: number },
): Promise<boolean> {
  const { slackUrl, slackApprovals, lang: l } = await settingsOf(a.repoId);
  if (!slackUrl || !slackApprovals) return false;
  await postToSlack(slackUrl, approvalSlackText(a, l));
  return true;
}

/**
 * Test finished: notifies the configured channels if a problem was found. Channel errors don't
 * affect each other; all are tried and errors are logged through `onError`.
 */
export async function notifyRunFinished(
  run: Run,
  conclusion: string,
  summary: string | null,
  bugs: AlertBug[],
  onError: (channel: string, err: unknown) => void = () => {},
): Promise<void> {
  if (conclusion !== "failure" || !run.repoId) return;
  const { slackUrl, discordUrl, teamsUrl, notifyEmail, lang: l } = await settingsOf(run.repoId);
  if (!slackUrl && !discordUrl && !teamsUrl && !notifyEmail) return;
  const alert = buildAlert(run, summary, bugs, l);
  const tasks: Promise<void>[] = [];
  if (slackUrl) {
    tasks.push(postToSlack(slackUrl, slackText(alert)).catch((e) => onError("slack", e)));
  }
  if (discordUrl) {
    tasks.push(
      postToChat("discord", discordUrl, { discord: discordText(alert) }).catch((e) =>
        onError("discord", e),
      ),
    );
  }
  if (teamsUrl) {
    tasks.push(
      postToChat("teams", teamsUrl, { teams: teamsCard(alert) }).catch((e) => onError("teams", e)),
    );
  }
  if (notifyEmail && (run.teamId || run.userId)) {
    tasks.push(
      (async () => {
        // To the team's owner (the run's owner for old runs without a team)
        const [u] = run.teamId
          ? await db
              .select({ email: user.email })
              .from(teamMembers)
              .innerJoin(user, eq(user.id, teamMembers.userId))
              .where(and(eq(teamMembers.teamId, run.teamId), eq(teamMembers.role, "owner")))
          : await db.select({ email: user.email }).from(user).where(eq(user.id, run.userId!));
        if (!u) return;
        const { subject, text } = emailText(alert);
        await sendRunAlertEmail(u.email, subject, text);
      })().catch((e) => onError("email", e)),
    );
  }
  await Promise.all(tasks);
}
