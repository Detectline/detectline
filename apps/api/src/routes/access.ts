/**
 * Preview access: Vercel protection secret and test accounts (per repository).
 *
 * For team members (the team's repositories; everyone can view, owners and moderators can change):
 *   GET    /me/projects/:repoId/access                 settings (passwords are never returned)
 *   PUT    /me/projects/:repoId/access/vercel          save the Vercel secret { secret }
 *   DELETE /me/projects/:repoId/access/vercel          delete the Vercel secret
 *   PUT    /me/projects/:repoId/access/basic-auth      Basic auth { username, password }
 *   DELETE /me/projects/:repoId/access/basic-auth      delete Basic auth
 *   PUT    /me/projects/:repoId/access/cloudflare      Cloudflare Access token { clientId, clientSecret }
 *   DELETE /me/projects/:repoId/access/cloudflare      delete the Cloudflare Access token
 *   PUT    /me/projects/:repoId/access/device          also test on a phone { mobileDevice | null }
 *   PUT    /me/projects/:repoId/access/model           model for tests { modelTier }
 *   PUT    /me/projects/:repoId/access/training        training opt-out { optOut }: traces of
 *                                                      later tests aren't collected
 *   PUT    /me/projects/:repoId/access/notify-email    email when a problem is found { enabled }
 *   PUT    /me/projects/:repoId/access/slack           save the Slack webhook URL { url }
 *   DELETE /me/projects/:repoId/access/slack           delete the Slack webhook URL
 *   POST   /me/projects/:repoId/access/slack/test      test message to the saved URL
 *   PUT    /me/projects/:repoId/access/chat/:channel   Discord or Teams webhook { url }
 *   DELETE /me/projects/:repoId/access/chat/:channel   delete
 *   POST   /me/projects/:repoId/access/chat/:channel/test  test message
 *   PUT    /me/projects/:repoId/access/instructions    standing team instructions { instructions }
 *   PUT    /me/projects/:repoId/access/browser         browser language and time zone { locale, timezone }
 *   PUT    /me/projects/:repoId/access/double-submit   double-click check { enabled }
 *   PUT    /me/projects/:repoId/access/report-language language of PR comments and notifications { language }
 *   POST   /me/projects/:repoId/access/badge           creates / regenerates the README badge link
 *   DELETE /me/projects/:repoId/access/badge           turns off the README badge
 *   PUT    /me/projects/:repoId/access/issues          issue tracker { tracker: github } |
 *                                                      { tracker: linear, teamKey, apiKey? } |
 *                                                      { tracker: jira, site, email, projectKey, apiToken? }
 *   DELETE /me/projects/:repoId/access/issues          remove the issue tracker
 *   PUT    /me/projects/:repoId/access/auto-approve    auto-approve limit { maxUsd | null } (owner)
 *   POST   /me/projects/:repoId/accounts               add a test account
 *   PATCH  /me/projects/:repoId/accounts/:id           edit (password unchanged if left empty)
 *   DELETE /me/projects/:repoId/accounts/:id           delete
 *
 * For the worker: GET /internal/runs/:id/access (registered in routes/runs.ts). Passwords are
 * decrypted and given to the worker only while a run is in progress and only for that run's
 * repository; they never appear in the queued job (Redis).
 */
import { newBadgeToken } from "../badge/badge";
import { isLang, REPORT_LANGUAGES } from "../i18n";
import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { and, asc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { MOBILE_DEVICES, ModelTier } from "@detectline/shared";
import { tierOf } from "../costs";
import { db } from "../db/client";
import { env } from "../env";
import { repoSettings, runs, testAccounts, type TestAccount } from "../db/schema";
import { fromOwnSite, requireTeam, requireTeamPermission } from "../teams/context";
import { audit } from "../teams/audit";
import { findTeamRepo } from "../runs/project-notes";
import {
  CHAT_CHANNELS,
  CHAT_WEBHOOK_RE,
  chatContext,
  connectedText,
  postToChat,
  postToSlack,
  SLACK_WEBHOOK_RE,
  slackContext,
  type ChatChannel,
} from "../notify";
import { decryptSecret, encryptSecret, secretsEnabled } from "../secrets";
import {
  JIRA_PROJECT_RE,
  JIRA_SITE_RE,
  LINEAR_TEAM_RE,
  type IssueTracker,
} from "../issues/trackers";

export const MAX_ACCOUNTS = 5;

const vercelContext = (repoId: number) => `vercel_bypass:${repoId}`;
export const linearKeyContext = (repoId: number) => `linear_key:${repoId}`;
export const jiraTokenContext = (repoId: number) => `jira_token:${repoId}`;
const basicAuthContext = (repoId: number) => `basic_auth:${repoId}`;
const cfAccessContext = (repoId: number) => `cf_access:${repoId}`;
const accountContext = (repoId: number, id: string) => `test_account:${repoId}:${id}`;

const RepoParams = z.object({ repoId: z.coerce.number().int().positive() });
const AccountParams = RepoParams.extend({ id: z.string().uuid() });

const trimmed = (max: number) => z.string().trim().min(1).max(max);
// Sign-in address: a relative path like "/login" or a full https URL
const LoginUrl = z
  .string()
  .trim()
  .max(500)
  .refine((v) => v === "" || v.startsWith("/") || /^https?:\/\//i.test(v), "invalid_url");

const AccountBody = z.object({
  label: trimmed(40),
  username: trimmed(200),
  password: z.string().min(1).max(500),
  loginUrl: LoginUrl.optional(),
  notes: z.string().trim().max(300).optional(),
});
const AccountPatch = AccountBody.partial().extend({
  // Empty password: don't change it
  password: z.string().max(500).optional(),
});
const VercelBody = z.object({ secret: z.string().trim().min(8).max(200) });
// A Basic auth username can't contain ":" (the header is "user:password")
const BasicAuthBody = z.object({
  username: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .refine((v) => !v.includes(":"), "colon"),
  password: z.string().min(1).max(500),
});
// Cloudflare service token: Client ID in the form "<hex>.access"
const CfAccessBody = z.object({
  clientId: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9._-]{8,200}$/),
  clientSecret: z.string().trim().min(16).max(500),
});
const DeviceBody = z.object({ mobileDevice: z.enum(MOBILE_DEVICES).nullable() });
const ModelBody = z.object({ modelTier: ModelTier });
const TrainingBody = z.object({ optOut: z.boolean() });
export const MAX_TEAM_INSTRUCTIONS = 10;
// Language and time zone are validated with Intl; an empty value falls back to the default
const validLocale = (v: string) => {
  try {
    return Intl.getCanonicalLocales(v)[0] ?? null;
  } catch {
    return null;
  }
};
const validTimezone = (v: string) => {
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: v }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
};
const AutoApproveBody = z.object({
  maxUsd: z
    .number()
    .positive()
    .max(1_000)
    .transform((n) => Math.round(n * 100) / 100)
    .nullable(),
});
const IssueTrackerBody = z.discriminatedUnion("tracker", [
  z.object({ tracker: z.literal("github") }),
  z.object({
    tracker: z.literal("linear"),
    teamKey: z.string().trim().regex(LINEAR_TEAM_RE),
    apiKey: z.string().trim().min(20).max(200).optional(),
  }),
  z.object({
    tracker: z.literal("jira"),
    site: z
      .string()
      .trim()
      .toLowerCase()
      .transform((v) => v.replace(/\/+$/, ""))
      .pipe(z.string().regex(JIRA_SITE_RE)),
    email: z.string().trim().email().max(200),
    projectKey: z.string().trim().toUpperCase().pipe(z.string().regex(JIRA_PROJECT_RE)),
    apiToken: z.string().trim().min(10).max(500).optional(),
  }),
]);

/** The tracker shown on the settings page (keys and tokens are never returned). */
function viewIssueTracker(s: typeof repoSettings.$inferSelect | undefined) {
  const tracker = s?.issueTracker as IssueTracker | null | undefined;
  if (!s || !tracker) return null;
  if (tracker === "linear")
    return { tracker, teamKey: s.linearTeamKey, keyLast4: s.linearKeyLast4 };
  if (tracker === "jira")
    return { tracker, site: s.jiraSite, email: s.jiraEmail, projectKey: s.jiraProjectKey };
  return { tracker };
}

const ReportLanguageBody = z.object({ language: z.enum(REPORT_LANGUAGES) });
const DoubleSubmitBody = z.object({ enabled: z.boolean() });
const BrowserBody = z.object({
  locale: z.string().trim().max(35).nullable(),
  timezone: z.string().trim().max(64).nullable(),
});
const InstructionsBody = z.object({
  instructions: z
    .array(z.string().trim().max(500))
    .max(MAX_TEAM_INSTRUCTIONS)
    .transform((xs) => xs.filter(Boolean)),
});
const NotifyEmailBody = z.object({ enabled: z.boolean() });
const SlackBody = z.object({ url: z.string().trim().regex(SLACK_WEBHOOK_RE) });
const ChatParams = z.object({
  repoId: z.coerce.number().int().positive(),
  channel: z.enum(CHAT_CHANNELS),
});
const ChatBody = z.object({ url: z.string().trim().max(2100) });
const CHAT_COLUMNS = {
  discord: { enc: "discordWebhookEnc", last4: "discordWebhookLast4" },
  teams: { enc: "teamsWebhookEnc", last4: "teamsWebhookLast4" },
} as const satisfies Record<ChatChannel, { enc: string; last4: string }>;

function viewAccount(a: TestAccount) {
  return {
    id: a.id,
    label: a.label,
    username: a.username,
    loginUrl: a.loginUrl,
    notes: a.notes,
    updatedAt: a.updatedAt.toISOString(),
  };
}

async function ownRepo(req: FastifyRequest, reply: FastifyReply) {
  const p = RepoParams.safeParse(req.params);
  if (!p.success) {
    await reply.code(404).send({ error: "not_found" });
    return null;
  }
  const repo = await findTeamRepo(req.team!.id, p.data.repoId);
  if (!repo) {
    await reply.code(404).send({ error: "not_found" });
    return null;
  }
  return repo;
}

/** Returns 503 without an encryption key. Called from the endpoints that change things. */
async function needSecrets(reply: FastifyReply) {
  if (secretsEnabled()) return true;
  await reply.code(503).send({ error: "secrets_disabled" });
  return false;
}

/** The project setting's name for the audit log (from the last segment of the route). */
const SETTING_LABEL: Record<string, string> = {
  "access/device": "phone testing",
  "access/model": "AI model",
  "access/training": "training data opt-out",
  "access/notify-email": "email notifications",
  "access/slack": "Slack notifications",
  "access/slack-approvals": "approval requests in Slack",
  "access/chat/:channel": "Discord or Teams notifications",
  "access/instructions": "team instructions",
  "access/browser": "browser language and time zone",
  "access/double-submit": "double-submit check",
  "access/report-language": "report language",
  "access/badge": "README badge",
  "access/auto-approve": "automatic approval",
  "access/issues": "issue tracker",
  "access/vercel": "Vercel protection bypass",
  "access/basic-auth": "basic auth",
  "access/cloudflare": "Cloudflare Access",
  accounts: "test accounts",
  "accounts/:id": "test accounts",
};

export async function accessRoutes(app: FastifyInstance) {
  // Project setting changes are written to the team's audit log (successful changes only;
  // values aren't written, only which setting changed)
  app.addHook("onResponse", async (req, reply) => {
    if (req.method === "GET" || reply.statusCode >= 300 || !req.team || !req.user) return;
    const m = /^\/me\/projects\/:repoId\/(.+)$/.exec(req.routeOptions.url ?? "");
    const label = m ? SETTING_LABEL[m[1]!] : undefined;
    if (!label) return;
    const repoId = Number((req.params as { repoId?: string }).repoId);
    const repo = Number.isFinite(repoId) ? await findTeamRepo(req.team.id, repoId) : null;
    await audit({
      teamId: req.team.id,
      actor: req.user,
      action: "project.setting_changed",
      target: repo?.fullName ?? null,
      details: {
        setting: label,
        change: req.method === "DELETE" ? "removed" : req.method === "POST" ? "added" : "updated",
      },
    });
  });

  app.get("/me/projects/:repoId/access", { preHandler: requireTeam }, async (req, reply) => {
    const repo = await ownRepo(req, reply);
    if (!repo) return;
    const [settings] = await db.select().from(repoSettings).where(eq(repoSettings.repoId, repo.id));
    const accounts = await db
      .select()
      .from(testAccounts)
      .where(eq(testAccounts.repoId, repo.id))
      .orderBy(asc(testAccounts.createdAt));
    return {
      secretsEnabled: secretsEnabled(),
      vercelBypass: settings?.vercelBypassEnc ? { last4: settings.vercelBypassLast4 } : null,
      basicAuth:
        settings?.basicAuthPassEnc && settings.basicAuthUser
          ? { username: settings.basicAuthUser }
          : null,
      cloudflareAccess:
        settings?.cfAccessSecretEnc && settings.cfAccessClientId
          ? { clientId: settings.cfAccessClientId }
          : null,
      mobileDevice: settings?.mobileDevice ?? null,
      modelTier: tierOf(settings?.modelTier),
      trainingOptOut: settings?.trainingOptOut ?? false,
      teamInstructions: settings?.teamInstructions ?? [],
      browserLocale: settings?.browserLocale ?? null,
      browserTimezone: settings?.browserTimezone ?? null,
      detectedLocale: settings?.detectedLocale ?? null,
      doubleSubmitProbe: settings?.doubleSubmitProbe ?? false,
      reportLanguage: isLang(settings?.reportLanguage) ? settings.reportLanguage : "en",
      badgeToken: settings?.badgeToken ?? null,
      autoApproveMaxUsd: settings?.autoApproveMaxUsd ?? null,
      issueTracker: viewIssueTracker(settings),
      notifyEmail: settings?.notifyEmail ?? false,
      slackApprovals: settings?.slackApprovals ?? false,
      slack: settings?.slackWebhookEnc ? { last4: settings.slackWebhookLast4 } : null,
      discord: settings?.discordWebhookEnc ? { last4: settings.discordWebhookLast4 } : null,
      teams: settings?.teamsWebhookEnc ? { last4: settings.teamsWebhookLast4 } : null,
      accounts: accounts.map(viewAccount),
    };
  });

  // Also test on a phone: every approved test also runs on this device (separate run, separate cost).
  // Not a secret, so SECRETS_KEY isn't required.
  app.put(
    "/me/projects/:repoId/access/device",
    { preHandler: requireTeamPermission("project.settings") },
    async (req, reply) => {
      const repo = await ownRepo(req, reply);
      if (!repo) return;
      const b = DeviceBody.safeParse(req.body);
      if (!b.success) return reply.code(400).send({ error: "invalid" });
      const values = { mobileDevice: b.data.mobileDevice, updatedAt: new Date() };
      await db
        .insert(repoSettings)
        .values({ repoId: repo.id, ...values })
        .onConflictDoUpdate({ target: repoSettings.repoId, set: values });
      return { mobileDevice: values.mobileDevice };
    },
  );

  // Model for tests. Only affects approval requests opened from now on: a waiting request keeps
  // the model and estimate from when it was opened.
  app.put(
    "/me/projects/:repoId/access/model",
    { preHandler: requireTeamPermission("project.settings") },
    async (req, reply) => {
      const repo = await ownRepo(req, reply);
      if (!repo) return;
      const b = ModelBody.safeParse(req.body);
      if (!b.success) return reply.code(400).send({ error: "invalid" });
      const values = { modelTier: b.data.modelTier, updatedAt: new Date() };
      await db
        .insert(repoSettings)
        .values({ repoId: repo.id, ...values })
        .onConflictDoUpdate({ target: repoSettings.repoId, set: values });
      return { modelTier: values.modelTier };
    },
  );

  // Training opt-out. When turned on, traces of later tests aren't collected. Traces collected
  // until then aren't deleted (they stay and may be used, as the privacy policy says).
  app.put(
    "/me/projects/:repoId/access/training",
    { preHandler: requireTeamPermission("project.settings") },
    async (req, reply) => {
      const repo = await ownRepo(req, reply);
      if (!repo) return;
      const b = TrainingBody.safeParse(req.body);
      if (!b.success) return reply.code(400).send({ error: "invalid" });
      const values = { trainingOptOut: b.data.optOut, updatedAt: new Date() };
      await db
        .insert(repoSettings)
        .values({ repoId: repo.id, ...values })
        .onConflictDoUpdate({ target: repoSettings.repoId, set: values });
      return { trainingOptOut: values.trainingOptOut };
    },
  );

  // Notification to the account's email when a problem is found
  app.put(
    "/me/projects/:repoId/access/notify-email",
    { preHandler: requireTeamPermission("project.settings") },
    async (req, reply) => {
      const repo = await ownRepo(req, reply);
      if (!repo) return;
      const b = NotifyEmailBody.safeParse(req.body);
      if (!b.success) return reply.code(400).send({ error: "invalid" });
      const values = { notifyEmail: b.data.enabled, updatedAt: new Date() };
      await db
        .insert(repoSettings)
        .values({ repoId: repo.id, ...values })
        .onConflictDoUpdate({ target: repoSettings.repoId, set: values });
      return { notifyEmail: values.notifyEmail };
    },
  );

  // Whether approval requests also go to the Slack channel (the link in the message approves in Detectline)
  app.put(
    "/me/projects/:repoId/access/slack-approvals",
    { preHandler: requireTeamPermission("project.settings") },
    async (req, reply) => {
      const repo = await ownRepo(req, reply);
      if (!repo) return;
      const b = NotifyEmailBody.safeParse(req.body);
      if (!b.success) return reply.code(400).send({ error: "invalid" });
      const values = { slackApprovals: b.data.enabled, updatedAt: new Date() };
      await db
        .insert(repoSettings)
        .values({ repoId: repo.id, ...values })
        .onConflictDoUpdate({ target: repoSettings.repoId, set: values });
      return { slackApprovals: values.slackApprovals };
    },
  );

  // Slack Incoming Webhook: the URL is stored like a secret (its holder can post to the channel)
  app.put(
    "/me/projects/:repoId/access/slack",
    { preHandler: requireTeamPermission("project.settings") },
    async (req, reply) => {
      const repo = await ownRepo(req, reply);
      if (!repo || !(await needSecrets(reply))) return;
      const b = SlackBody.safeParse(req.body);
      if (!b.success) return reply.code(400).send({ error: "invalid_slack_url" });
      const values = {
        slackWebhookEnc: encryptSecret(b.data.url, slackContext(repo.id)),
        slackWebhookLast4: b.data.url.slice(-4),
        updatedAt: new Date(),
      };
      await db
        .insert(repoSettings)
        .values({ repoId: repo.id, ...values })
        .onConflictDoUpdate({ target: repoSettings.repoId, set: values });
      return { slack: { last4: values.slackWebhookLast4 } };
    },
  );

  app.delete(
    "/me/projects/:repoId/access/slack",
    { preHandler: requireTeamPermission("project.settings") },
    async (req, reply) => {
      const repo = await ownRepo(req, reply);
      if (!repo) return;
      await db
        .update(repoSettings)
        .set({ slackWebhookEnc: null, slackWebhookLast4: null, updatedAt: new Date() })
        .where(eq(repoSettings.repoId, repo.id));
      return { ok: true };
    },
  );

  app.post(
    "/me/projects/:repoId/access/slack/test",
    {
      preHandler: requireTeamPermission("project.settings"),
      config: { rateLimit: { max: 5, timeWindow: "1 minute" } },
    },
    async (req, reply) => {
      const repo = await ownRepo(req, reply);
      if (!repo || !(await needSecrets(reply))) return;
      const [s] = await db
        .select({ enc: repoSettings.slackWebhookEnc })
        .from(repoSettings)
        .where(eq(repoSettings.repoId, repo.id));
      if (!s?.enc) return reply.code(404).send({ error: "not_found" });
      try {
        await postToSlack(
          decryptSecret(s.enc, slackContext(repo.id)),
          `Detectline is connected. Problems found in ${repo.fullName} will be posted here.`,
        );
      } catch {
        return reply.code(502).send({ error: "slack_failed" });
      }
      return { ok: true };
    },
  );

  // Discord and Microsoft Teams: like Slack, "problem found" messages (URL stored encrypted)
  app.put(
    "/me/projects/:repoId/access/chat/:channel",
    { preHandler: requireTeamPermission("project.settings") },
    async (req, reply) => {
      const p = ChatParams.safeParse(req.params);
      if (!p.success) return reply.code(404).send({ error: "not_found" });
      const repo = await ownRepo(req, reply);
      if (!repo || !(await needSecrets(reply))) return;
      const b = ChatBody.safeParse(req.body);
      const ch = p.data.channel;
      if (!b.success || !CHAT_WEBHOOK_RE[ch].test(b.data.url))
        return reply.code(400).send({ error: `invalid_${ch}_url` });
      const cols = CHAT_COLUMNS[ch];
      const values = {
        [cols.enc]: encryptSecret(b.data.url, chatContext(ch, repo.id)),
        [cols.last4]: b.data.url.slice(-4),
        updatedAt: new Date(),
      };
      await db
        .insert(repoSettings)
        .values({ repoId: repo.id, ...values })
        .onConflictDoUpdate({ target: repoSettings.repoId, set: values });
      return { [ch]: { last4: b.data.url.slice(-4) } };
    },
  );

  app.delete(
    "/me/projects/:repoId/access/chat/:channel",
    { preHandler: requireTeamPermission("project.settings") },
    async (req, reply) => {
      const p = ChatParams.safeParse(req.params);
      if (!p.success) return reply.code(404).send({ error: "not_found" });
      const repo = await ownRepo(req, reply);
      if (!repo) return;
      const cols = CHAT_COLUMNS[p.data.channel];
      await db
        .update(repoSettings)
        .set({ [cols.enc]: null, [cols.last4]: null, updatedAt: new Date() })
        .where(eq(repoSettings.repoId, repo.id));
      return { ok: true };
    },
  );

  app.post(
    "/me/projects/:repoId/access/chat/:channel/test",
    {
      preHandler: requireTeamPermission("project.settings"),
      config: { rateLimit: { max: 5, timeWindow: "1 minute" } },
    },
    async (req, reply) => {
      const p = ChatParams.safeParse(req.params);
      if (!p.success) return reply.code(404).send({ error: "not_found" });
      const repo = await ownRepo(req, reply);
      if (!repo || !(await needSecrets(reply))) return;
      const ch = p.data.channel;
      const [s] = await db.select().from(repoSettings).where(eq(repoSettings.repoId, repo.id));
      const enc = s?.[CHAT_COLUMNS[ch].enc];
      if (!enc) return reply.code(404).send({ error: "not_found" });
      try {
        await postToChat(ch, decryptSecret(enc, chatContext(ch, repo.id)), {
          text: connectedText(repo.fullName),
        });
      } catch {
        return reply.code(502).send({ error: `${ch}_failed` });
      }
      return { ok: true };
    },
  );

  // Standing team instructions: added to every test opened from now on
  app.put(
    "/me/projects/:repoId/access/instructions",
    { preHandler: requireTeamPermission("project.settings") },
    async (req, reply) => {
      const repo = await ownRepo(req, reply);
      if (!repo) return;
      const b = InstructionsBody.safeParse(req.body);
      if (!b.success) return reply.code(400).send({ error: "invalid_instructions" });
      const values = { teamInstructions: b.data.instructions, updatedAt: new Date() };
      await db
        .insert(repoSettings)
        .values({ repoId: repo.id, ...values })
        .onConflictDoUpdate({ target: repoSettings.repoId, set: values });
      return { teamInstructions: values.teamInstructions };
    },
  );

  // Browser language and time zone for tests: the site opens the way its own users see it
  app.put(
    "/me/projects/:repoId/access/browser",
    { preHandler: requireTeamPermission("project.settings") },
    async (req, reply) => {
      const repo = await ownRepo(req, reply);
      if (!repo) return;
      const b = BrowserBody.safeParse(req.body);
      if (!b.success) return reply.code(400).send({ error: "invalid_browser" });
      const locale = b.data.locale ? validLocale(b.data.locale) : null;
      const timezone = b.data.timezone ? validTimezone(b.data.timezone) : null;
      if ((b.data.locale && !locale) || (b.data.timezone && !timezone)) {
        return reply.code(400).send({ error: "invalid_browser" });
      }
      const values = { browserLocale: locale, browserTimezone: timezone, updatedAt: new Date() };
      await db
        .insert(repoSettings)
        .values({ repoId: repo.id, ...values })
        .onConflictDoUpdate({ target: repoSettings.repoId, set: values });
      return { browserLocale: locale, browserTimezone: timezone };
    },
  );

  // Issue tracker: one-click issues from a test that found a problem. Keys and tokens are stored
  // encrypted; left empty, the saved one stays (only for the same tracker).
  app.put(
    "/me/projects/:repoId/access/issues",
    { preHandler: requireTeamPermission("project.settings") },
    async (req, reply) => {
      const repo = await ownRepo(req, reply);
      if (!repo) return;
      const b = IssueTrackerBody.safeParse(req.body);
      if (!b.success) return reply.code(400).send({ error: "invalid_issue_tracker" });
      const [current] = await db
        .select()
        .from(repoSettings)
        .where(eq(repoSettings.repoId, repo.id));
      const cleared = {
        linearKeyEnc: null,
        linearKeyLast4: null,
        linearTeamKey: null,
        jiraSite: null,
        jiraEmail: null,
        jiraTokenEnc: null,
        jiraProjectKey: null,
      };
      let values: Partial<typeof repoSettings.$inferInsert>;
      const d = b.data;
      if (d.tracker === "github") {
        values = { ...cleared, issueTracker: "github" };
      } else {
        if (!secretsEnabled()) return reply.code(400).send({ error: "secrets_disabled" });
        if (d.tracker === "linear") {
          const keep = current?.issueTracker === "linear" ? current.linearKeyEnc : null;
          if (!d.apiKey && !keep) return reply.code(400).send({ error: "missing_secret" });
          values = {
            ...cleared,
            issueTracker: "linear",
            linearTeamKey: d.teamKey.toUpperCase(),
            linearKeyEnc: d.apiKey ? encryptSecret(d.apiKey, linearKeyContext(repo.id)) : keep,
            linearKeyLast4: d.apiKey ? d.apiKey.slice(-4) : current!.linearKeyLast4,
          };
        } else {
          const keep = current?.issueTracker === "jira" ? current.jiraTokenEnc : null;
          if (!d.apiToken && !keep) return reply.code(400).send({ error: "missing_secret" });
          values = {
            ...cleared,
            issueTracker: "jira",
            jiraSite: d.site,
            jiraEmail: d.email,
            jiraProjectKey: d.projectKey,
            jiraTokenEnc: d.apiToken ? encryptSecret(d.apiToken, jiraTokenContext(repo.id)) : keep,
          };
        }
      }
      const set = { ...values, updatedAt: new Date() };
      await db
        .insert(repoSettings)
        .values({ repoId: repo.id, ...set })
        .onConflictDoUpdate({ target: repoSettings.repoId, set });
      const [after] = await db.select().from(repoSettings).where(eq(repoSettings.repoId, repo.id));
      return { issueTracker: viewIssueTracker(after) };
    },
  );

  app.delete(
    "/me/projects/:repoId/access/issues",
    { preHandler: requireTeamPermission("project.settings") },
    async (req, reply) => {
      const repo = await ownRepo(req, reply);
      if (!repo) return;
      await db
        .update(repoSettings)
        .set({
          issueTracker: null,
          linearKeyEnc: null,
          linearKeyLast4: null,
          linearTeamKey: null,
          jiraSite: null,
          jiraEmail: null,
          jiraTokenEnc: null,
          jiraProjectKey: null,
          updatedAt: new Date(),
        })
        .where(eq(repoSettings.repoId, repo.id));
      return { issueTracker: null };
    },
  );

  // Auto-approve spends the team's Anthropic credit without approval, so only the owner turns it on
  app.put(
    "/me/projects/:repoId/access/auto-approve",
    { preHandler: requireTeamPermission("spending.manage") },
    async (req, reply) => {
      const repo = await ownRepo(req, reply);
      if (!repo) return;
      const b = AutoApproveBody.safeParse(req.body);
      if (!b.success) return reply.code(400).send({ error: "invalid_auto_approve" });
      const values = { autoApproveMaxUsd: b.data.maxUsd, updatedAt: new Date() };
      await db
        .insert(repoSettings)
        .values({ repoId: repo.id, ...values })
        .onConflictDoUpdate({ target: repoSettings.repoId, set: values });
      return { autoApproveMaxUsd: values.autoApproveMaxUsd };
    },
  );

  // Double-click check: creates extra records on the preview, so the owner turns it on
  app.put(
    "/me/projects/:repoId/access/double-submit",
    { preHandler: requireTeamPermission("project.settings") },
    async (req, reply) => {
      const repo = await ownRepo(req, reply);
      if (!repo) return;
      const b = DoubleSubmitBody.safeParse(req.body);
      if (!b.success) return reply.code(400).send({ error: "invalid" });
      const values = { doubleSubmitProbe: b.data.enabled, updatedAt: new Date() };
      await db
        .insert(repoSettings)
        .values({ repoId: repo.id, ...values })
        .onConflictDoUpdate({ target: repoSettings.repoId, set: values });
      return { doubleSubmitProbe: values.doubleSubmitProbe };
    },
  );

  // Language of PR comments, checks and notifications (i18n.ts)
  app.put(
    "/me/projects/:repoId/access/report-language",
    { preHandler: requireTeamPermission("project.settings") },
    async (req, reply) => {
      const repo = await ownRepo(req, reply);
      if (!repo) return;
      const b = ReportLanguageBody.safeParse(req.body);
      if (!b.success) return reply.code(400).send({ error: "invalid" });
      const values = { reportLanguage: b.data.language, updatedAt: new Date() };
      await db
        .insert(repoSettings)
        .values({ repoId: repo.id, ...values })
        .onConflictDoUpdate({ target: repoSettings.repoId, set: values });
      return { reportLanguage: values.reportLanguage };
    },
  );

  // README badge: a new token invalidates the old link (badge/badge.ts)
  app.post(
    "/me/projects/:repoId/access/badge",
    { preHandler: requireTeamPermission("project.settings") },
    async (req, reply) => {
      if (!fromOwnSite(req)) return reply.code(403).send({ error: "forbidden" });
      const repo = await ownRepo(req, reply);
      if (!repo) return;
      const values = { badgeToken: newBadgeToken(), updatedAt: new Date() };
      await db
        .insert(repoSettings)
        .values({ repoId: repo.id, ...values })
        .onConflictDoUpdate({ target: repoSettings.repoId, set: values });
      return { badgeToken: values.badgeToken };
    },
  );

  app.delete(
    "/me/projects/:repoId/access/badge",
    { preHandler: requireTeamPermission("project.settings") },
    async (req, reply) => {
      if (!fromOwnSite(req)) return reply.code(403).send({ error: "forbidden" });
      const repo = await ownRepo(req, reply);
      if (!repo) return;
      await db
        .update(repoSettings)
        .set({ badgeToken: null, updatedAt: new Date() })
        .where(eq(repoSettings.repoId, repo.id));
      return { badgeToken: null };
    },
  );

  app.put(
    "/me/projects/:repoId/access/vercel",
    { preHandler: requireTeamPermission("project.settings") },
    async (req, reply) => {
      const repo = await ownRepo(req, reply);
      if (!repo || !(await needSecrets(reply))) return;
      const b = VercelBody.safeParse(req.body);
      if (!b.success) return reply.code(400).send({ error: "invalid" });
      const values = {
        vercelBypassEnc: encryptSecret(b.data.secret, vercelContext(repo.id)),
        vercelBypassLast4: b.data.secret.slice(-4),
        updatedAt: new Date(),
      };
      await db
        .insert(repoSettings)
        .values({ repoId: repo.id, ...values })
        .onConflictDoUpdate({ target: repoSettings.repoId, set: values });
      return { vercelBypass: { last4: values.vercelBypassLast4 } };
    },
  );

  app.delete(
    "/me/projects/:repoId/access/vercel",
    { preHandler: requireTeamPermission("project.settings") },
    async (req, reply) => {
      const repo = await ownRepo(req, reply);
      if (!repo) return;
      await db
        .update(repoSettings)
        .set({ vercelBypassEnc: null, vercelBypassLast4: null, updatedAt: new Date() })
        .where(eq(repoSettings.repoId, repo.id));
      return { ok: true };
    },
  );

  app.put(
    "/me/projects/:repoId/access/basic-auth",
    { preHandler: requireTeamPermission("project.settings") },
    async (req, reply) => {
      const repo = await ownRepo(req, reply);
      if (!repo || !(await needSecrets(reply))) return;
      const b = BasicAuthBody.safeParse(req.body);
      if (!b.success) return reply.code(400).send({ error: "invalid_basic_auth" });
      const values = {
        basicAuthUser: b.data.username,
        basicAuthPassEnc: encryptSecret(b.data.password, basicAuthContext(repo.id)),
        updatedAt: new Date(),
      };
      await db
        .insert(repoSettings)
        .values({ repoId: repo.id, ...values })
        .onConflictDoUpdate({ target: repoSettings.repoId, set: values });
      return { basicAuth: { username: values.basicAuthUser } };
    },
  );

  app.delete(
    "/me/projects/:repoId/access/basic-auth",
    { preHandler: requireTeamPermission("project.settings") },
    async (req, reply) => {
      const repo = await ownRepo(req, reply);
      if (!repo) return;
      await db
        .update(repoSettings)
        .set({ basicAuthUser: null, basicAuthPassEnc: null, updatedAt: new Date() })
        .where(eq(repoSettings.repoId, repo.id));
      return { ok: true };
    },
  );

  app.put(
    "/me/projects/:repoId/access/cloudflare",
    { preHandler: requireTeamPermission("project.settings") },
    async (req, reply) => {
      const repo = await ownRepo(req, reply);
      if (!repo || !(await needSecrets(reply))) return;
      const b = CfAccessBody.safeParse(req.body);
      if (!b.success) return reply.code(400).send({ error: "invalid_cf_access" });
      const values = {
        cfAccessClientId: b.data.clientId,
        cfAccessSecretEnc: encryptSecret(b.data.clientSecret, cfAccessContext(repo.id)),
        updatedAt: new Date(),
      };
      await db
        .insert(repoSettings)
        .values({ repoId: repo.id, ...values })
        .onConflictDoUpdate({ target: repoSettings.repoId, set: values });
      return { cloudflareAccess: { clientId: values.cfAccessClientId } };
    },
  );

  app.delete(
    "/me/projects/:repoId/access/cloudflare",
    { preHandler: requireTeamPermission("project.settings") },
    async (req, reply) => {
      const repo = await ownRepo(req, reply);
      if (!repo) return;
      await db
        .update(repoSettings)
        .set({ cfAccessClientId: null, cfAccessSecretEnc: null, updatedAt: new Date() })
        .where(eq(repoSettings.repoId, repo.id));
      return { ok: true };
    },
  );

  app.post(
    "/me/projects/:repoId/accounts",
    { preHandler: requireTeamPermission("project.settings") },
    async (req, reply) => {
      const repo = await ownRepo(req, reply);
      if (!repo || !(await needSecrets(reply))) return;
      const b = AccountBody.safeParse(req.body);
      if (!b.success) return reply.code(400).send({ error: "invalid", issues: b.error.issues });

      const existing = await db
        .select({ id: testAccounts.id, label: testAccounts.label })
        .from(testAccounts)
        .where(eq(testAccounts.repoId, repo.id));
      if (existing.length >= MAX_ACCOUNTS) return reply.code(409).send({ error: "limit" });
      if (existing.some((e) => e.label.toLowerCase() === b.data.label.toLowerCase())) {
        return reply.code(409).send({ error: "duplicate" });
      }

      const id = randomUUID();
      const [row] = await db
        .insert(testAccounts)
        .values({
          id,
          repoId: repo.id,
          label: b.data.label,
          username: b.data.username,
          passwordEnc: encryptSecret(b.data.password, accountContext(repo.id, id)),
          loginUrl: b.data.loginUrl || null,
          notes: b.data.notes || null,
        })
        .returning();
      return reply.code(201).send({ account: viewAccount(row!) });
    },
  );

  app.patch(
    "/me/projects/:repoId/accounts/:id",
    { preHandler: requireTeamPermission("project.settings") },
    async (req, reply) => {
      const repo = await ownRepo(req, reply);
      if (!repo || !(await needSecrets(reply))) return;
      const p = AccountParams.safeParse(req.params);
      const b = AccountPatch.safeParse(req.body);
      if (!p.success) return reply.code(404).send({ error: "not_found" });
      if (!b.success) return reply.code(400).send({ error: "invalid", issues: b.error.issues });

      const [current] = await db
        .select()
        .from(testAccounts)
        .where(and(eq(testAccounts.id, p.data.id), eq(testAccounts.repoId, repo.id)));
      if (!current) return reply.code(404).send({ error: "not_found" });

      if (b.data.label && b.data.label.toLowerCase() !== current.label.toLowerCase()) {
        const clash = await db
          .select({ label: testAccounts.label })
          .from(testAccounts)
          .where(eq(testAccounts.repoId, repo.id));
        if (clash.some((c) => c.label.toLowerCase() === b.data.label!.toLowerCase())) {
          return reply.code(409).send({ error: "duplicate" });
        }
      }

      const [row] = await db
        .update(testAccounts)
        .set({
          ...(b.data.label ? { label: b.data.label } : {}),
          ...(b.data.username ? { username: b.data.username } : {}),
          ...(b.data.password
            ? { passwordEnc: encryptSecret(b.data.password, accountContext(repo.id, current.id)) }
            : {}),
          ...(b.data.loginUrl !== undefined ? { loginUrl: b.data.loginUrl || null } : {}),
          ...(b.data.notes !== undefined ? { notes: b.data.notes || null } : {}),
          updatedAt: new Date(),
        })
        .where(eq(testAccounts.id, current.id))
        .returning();
      return { account: viewAccount(row!) };
    },
  );

  app.delete(
    "/me/projects/:repoId/accounts/:id",
    { preHandler: requireTeamPermission("project.settings") },
    async (req, reply) => {
      const repo = await ownRepo(req, reply);
      if (!repo) return;
      const p = AccountParams.safeParse(req.params);
      if (!p.success) return reply.code(404).send({ error: "not_found" });
      const gone = await db
        .delete(testAccounts)
        .where(and(eq(testAccounts.id, p.data.id), eq(testAccounts.repoId, repo.id)))
        .returning({ id: testAccounts.id });
      if (!gone.length) return reply.code(404).send({ error: "not_found" });
      return { ok: true };
    },
  );
}

export interface RunAccess {
  vercelBypass?: string;
  basicAuth?: { username: string; password: string };
  cloudflareAccess?: { clientId: string; clientSecret: string };
  accounts: {
    label: string;
    username: string;
    password: string;
    loginUrl?: string;
    notes?: string;
  }[];
}

/**
 * For the worker: the run's repository's Vercel secret, preview password (basic auth), Cloudflare
 * Access token and test accounts, decrypted.
 * null if the run isn't in progress or isn't a GitHub run. Values that can't be decrypted are skipped.
 */
export async function loadRunAccess(
  runId: string,
  log: { warn: (o: object, m: string) => void },
): Promise<RunAccess | null> {
  const [run] = await db
    .select({ repoId: runs.repoId, status: runs.status })
    .from(runs)
    .where(and(eq(runs.id, runId), inArray(runs.status, ["queued", "running"])));
  if (!run?.repoId || !secretsEnabled()) return run ? { accounts: [] } : null;
  const repoId = run.repoId;

  const [settings] = await db.select().from(repoSettings).where(eq(repoSettings.repoId, repoId));
  const rows = await db
    .select()
    .from(testAccounts)
    .where(eq(testAccounts.repoId, repoId))
    .orderBy(asc(testAccounts.createdAt));

  const access: RunAccess = { accounts: [] };
  if (settings?.vercelBypassEnc) {
    try {
      access.vercelBypass = decryptSecret(settings.vercelBypassEnc, vercelContext(repoId));
    } catch (err) {
      log.warn({ err, repoId }, "Couldn't decrypt the Vercel secret");
    }
  }
  if (settings?.basicAuthPassEnc && settings.basicAuthUser) {
    try {
      access.basicAuth = {
        username: settings.basicAuthUser,
        password: decryptSecret(settings.basicAuthPassEnc, basicAuthContext(repoId)),
      };
    } catch (err) {
      log.warn({ err, repoId }, "Couldn't decrypt the Basic auth password");
    }
  }
  if (settings?.cfAccessSecretEnc && settings.cfAccessClientId) {
    try {
      access.cloudflareAccess = {
        clientId: settings.cfAccessClientId,
        clientSecret: decryptSecret(settings.cfAccessSecretEnc, cfAccessContext(repoId)),
      };
    } catch (err) {
      log.warn({ err, repoId }, "Couldn't decrypt the Cloudflare Access token");
    }
  }
  for (const a of rows) {
    try {
      access.accounts.push({
        label: a.label,
        username: a.username,
        password: decryptSecret(a.passwordEnc, accountContext(repoId, a.id)),
        ...(a.loginUrl ? { loginUrl: a.loginUrl } : {}),
        ...(a.notes ? { notes: a.notes } : {}),
      });
    } catch (err) {
      log.warn({ err, account: a.id }, "Couldn't decrypt the test account password");
    }
  }
  return access;
}
