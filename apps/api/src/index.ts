/**
 * api entry point (Fastify).
 *
 * Registered routes:
 *   /api/auth/*              sign-in, sign-up, email verification (Better Auth)  auth.ts
 *   /me/*                    dashboard data (usage, runs, stats)                 routes/account.ts, insights.ts
 *   /me/projects/*           project notes, test accounts, Vercel secret         routes/projects.ts, access.ts
 *   /github/*, /me/installations  linking a GitHub installation to the account  routes/github-account.ts
 *   /webhooks/github         GitHub App events                                    routes/github-webhook.ts
 *   /runs, /internal/runs/*  runs; /internal are the endpoints the worker uses    routes/runs.ts
 *   /v1/*, /mcp              public API and MCP server (API keys)                 routes/v1.ts, mcp.ts
 *
 * Background jobs: stuck-run sweeper (sweeper.ts), training trace cleanup (traces-cleanup.ts) and
 * more, started below. GitHub event handlers live under github/.
 */
import { clientIp } from "./client-ip";
import { redactUrl } from "./log-redact";
import { adminRoutes } from "./admin/routes";
import { drainBackground } from "./background";
import { env } from "./env";
import Fastify from "fastify";
import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import { Redis } from "ioredis";
import { ZodError } from "zod";
import { runRoutes } from "./routes/runs";
import { authRoutes } from "./routes/auth";
import { githubWebhookRoutes } from "./routes/github-webhook";
import { githubAccountRoutes } from "./routes/github-account";
import { accountRoutes } from "./routes/account";
import { accountDeletionRoutes } from "./routes/account-deletion";
import { passwordRoutes } from "./routes/password";
import { insightRoutes } from "./routes/insights";
import { githubApp } from "./github/app";
import { registerInstallationHandlers } from "./github/installations";
import { registerPrDetectionHandlers } from "./github/pr-detection";
import { registerDecisionHandlers } from "./github/decisions";
import { registerFeedbackHandlers } from "./github/feedback";
import { recordApiError } from "./api-errors";
import { startBackupSchedule } from "./db-backup";
import { startDigestSchedule } from "./digest";
import { startMonitor } from "./monitor";
import { startSweeper } from "./sweeper";
import { startTraceCleanup } from "./traces-cleanup";
import { startVideoCleanup } from "./videos-cleanup";
import { startNoteMaintenance } from "./runs/project-notes";
import { projectRoutes } from "./routes/projects";
import { accessRoutes } from "./routes/access";
import { teamRoutes } from "./routes/teams";
import { approvalRoutes } from "./routes/approvals";
import { modelKeyRoutes } from "./routes/model-key";
import { scheduleRoutes } from "./routes/schedules";
import { issueRoutes } from "./routes/issues";
import { apiKeyRoutes } from "./routes/api-keys";
import { teamDataRoutes } from "./routes/team-data";
import { demoRoutes } from "./routes/demo";
import { badgeRoutes } from "./routes/badge";
import { savedFlowRoutes } from "./routes/saved-flows";
import { startRetentionCleanup } from "./runs/retention";
import { v1Routes } from "./routes/v1";
import { mcpRoutes } from "./routes/mcp";
import { startScheduleRunner } from "./runs/schedules";
import { startTeamMigration } from "./teams/migrate";
import { appEnv } from "./app-env";
import { statusRoutes } from "./routes/status";

const app = Fastify({
  logger: {
    serializers: {
      // One-time keys in the URL are hidden (log-redact.ts). The IP is the real client IP the rate
      // limit uses: req.ip would be the leftmost X-Forwarded-For address, which the client can write
      req: (req) => ({
        method: req.method,
        url: redactUrl(req.url),
        remoteAddress: clientIp(req as unknown as Parameters<typeof clientIp>[0]),
      }),
    },
  },
  trustProxy: env.trustProxy,
});

// Only our own site may call from the browser
await app.register(cors, { origin: env.webOrigin, methods: ["GET", "POST"], credentials: true });

// Rate limit: counters live in Redis, so several api replicas share them.
// global: false -> only applies to endpoints with config.rateLimit.
await app.register(rateLimit, {
  global: false,
  redis: new Redis(env.redisUrl, { connectTimeout: 500, maxRetriesPerRequest: 1 }),
  nameSpace: "dl-ratelimit-",
  skipOnError: true, // don't block requests if Redis is unreachable
  // req.ip is the leftmost X-Forwarded-For address (which the client can write); the real IP is in
  // the X-Real-IP header Caddy sets (client-ip.ts)
  keyGenerator: clientIp,
  errorResponseBuilder: (_req, context) => ({
    statusCode: 429,
    error: "rate_limited",
    message: `Too many requests. Try again in ${context.after}.`,
    retryAfterSeconds: Math.ceil(context.ttl / 1000),
  }),
});

app.setErrorHandler((err, _req, reply) => {
  if (err instanceof ZodError) {
    return reply.code(400).send({ error: "validation", issues: err.issues });
  }
  const e = err as { statusCode?: number; message?: string; retryAfterSeconds?: number };
  if (e.statusCode === 429) {
    return reply.code(429).send({ error: "rate_limited", retryAfterSeconds: e.retryAfterSeconds });
  }
  if (e.statusCode && e.statusCode < 500) {
    return reply.code(e.statusCode).send({ error: "request_error", message: e.message });
  }
  app.log.error(err);
  recordApiError(err);
  return reply.code(500).send({ error: "internal" });
});

// Docker and Caddy health check
app.get("/health", async () => ({ ok: true }));

// Environment (staging / production): the web uses it for the staging banner. Not secret.
app.get("/env", async () => ({ env: appEnv }));

// Public component status: read by the status page (routes/status.ts)
statusRoutes(app);

// Linking an installation to a Detectline account, and account page data
await app.register(githubAccountRoutes);
await app.register(accountRoutes);
await app.register(accountDeletionRoutes);
await app.register(passwordRoutes);
await app.register(insightRoutes);
await app.register(projectRoutes);
await app.register(accessRoutes);
// Teams, members, invitations; on startup pre-teams accounts move to their own teams
await app.register(teamRoutes);
// Approving a test in Detectline from the link in Slack (same flow as the button on GitHub)
await app.register(approvalRoutes);
await app.register(modelKeyRoutes);
// Scheduled tests on the live site (Projects page)
await app.register(scheduleRoutes);
// Issues in GitHub Issues, Linear or Jira from a test that found a problem
await app.register(issueRoutes);
// Team API keys (Settings)
await app.register(apiKeyRoutes);
// The team's data: retention period and export (Team page)
await app.register(teamDataRoutes);
await app.register(demoRoutes);
await app.register(badgeRoutes);
// Saved flows (project page; "@detectline <name>", CLI, MCP)
await app.register(savedFlowRoutes);
startTeamMigration(app.log);

// Run endpoints (/runs and /internal/runs) are off by default. Without RUNS_ENABLED=true these
// routes aren't registered at all and requests get 404.
if (env.runsEnabled) {
  await app.register(runRoutes);
  // Public API (CLI, CI, MCP): start tests and read results with an API key
  await app.register(v1Routes);
  // MCP server (Claude Code etc.): start tests and read results with the same API key
  await app.register(mcpRoutes);
  // Every minute: close expired "running" and long-waiting "queued" runs
  startSweeper(app.log);
  // Every minute: is the worker running, is the queue moving, are errors rising (ALERT_EMAIL)
  startMonitor(app.log);
  // Hourly: delete training traces older than 7 days
  startTraceCleanup(app.log);
  startVideoCleanup(app.log);
  // Test details past the team's retention period (runs/retention.ts)
  startRetentionCleanup(app.log);
  // On startup migrate old project notes; hourly delete old notes of unresolved PRs
  startNoteMaintenance(app.log);
  // Hourly: last month's summary to owners on the 1st (digest.ts)
  startDigestSchedule(app.log);
  // Every minute: start scheduled tests that are due (runs/schedules.ts)
  startScheduleRunner(app.log);
} else {
  app.log.info("Run endpoints are off (RUNS_ENABLED=false)");
}
// Daily: database backup to R2 (BACKUP_HOUR_UTC; off if R2 isn't configured)
startBackupSchedule(app.log);
// GitHub App webhook. Off without GITHUB_APP_ID, the private key and GITHUB_WEBHOOK_SECRET.
if (githubApp) {
  registerInstallationHandlers();
  registerPrDetectionHandlers(app.log);
  registerDecisionHandlers(app.log);
  registerFeedbackHandlers(app.log);
  // Log every event on one line: which event, which repository, which installation
  githubApp.webhooks.onAny(({ id, name, payload }) => {
    const p = payload as {
      action?: string;
      repository?: { full_name?: string };
      installation?: { id?: number };
    };
    app.log.info(
      {
        delivery: id,
        event: name,
        action: p.action,
        repo: p.repository?.full_name,
        installation: p.installation?.id,
      },
      "GitHub event",
    );
  });
  await app.register(githubWebhookRoutes);
} else {
  app.log.info(
    "GitHub webhook is off (no GITHUB_APP_ID, private key or GITHUB_WEBHOOK_SECRET)",
  );
}
await app.register(authRoutes);
// Admin panel (admin/guard.ts): every request is 404 without ADMIN_EMAILS and ADMIN_URL_KEY
await app.register(adminRoutes);

await app.listen({ port: env.port, host: "0.0.0.0" });

// Graceful shutdown. In the container node runs as PID 1, and PID 1 ignores signals by default:
// without a handler Docker waited 10 seconds on deploy and killed the api with SIGKILL (requests in
// flight, e.g. a GitHub comment, were cut off). Now no new requests are taken and it exits when the
// running ones finish; it exits anyway after 8 seconds (before Docker's 10).
let closing = false;
const shutdown = (signal: string) => {
  if (closing) return;
  closing = true;
  app.log.info({ signal }, "Shutting down: not taking new requests, waiting for running ones");
  const deadline = Date.now() + 8000;
  setTimeout(() => process.exit(0), 8000).unref();
  app
    .close()
    // Work that continues after the response (GitHub events, PR results) is awaited in the remaining time
    .then(() => drainBackground(Math.max(0, deadline - Date.now())))
    .then(
      () => process.exit(0),
      (err) => {
        app.log.error(err, "Shutdown error");
        process.exit(1);
      },
    );
};
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
