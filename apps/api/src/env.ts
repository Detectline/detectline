import { config } from "dotenv";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Load the .env file at the repository root: apps/api/src/env.ts -> ../../../.env
config({ path: fileURLToPath(new URL("../../../.env", import.meta.url)) });

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing environment variable: ${name}`);
  return value;
}

// The GitHub App's private key: either a file path (production, under deploy/secrets) or a single
// line in .env (newlines written as \n).
function githubPrivateKey(): string {
  const file = process.env.GITHUB_APP_PRIVATE_KEY_FILE;
  // If a path is given but the file is missing the api still starts, only the webhook stays off
  if (file) return existsSync(file) ? readFileSync(file, "utf8") : "";
  return (process.env.GITHUB_APP_PRIVATE_KEY || "").replace(/\\n/g, "\n");
}

/** A secret value: from the file if a path is given, otherwise from .env (newlines written as \n). */
function fileOrValue(fileVar: string, valueVar: string, newlines = true): string {
  const file = process.env[fileVar];
  if (file) return existsSync(file) ? readFileSync(file, "utf8") : "";
  const v = process.env[valueVar] || "";
  return newlines ? v.replace(/\\n/g, "\n") : v;
}

const github = {
  // Tests can point this at a fake GitHub API
  apiUrl: process.env.GITHUB_API_URL || "https://api.github.com",
  appId: process.env.GITHUB_APP_ID || "",
  privateKey: githubPrivateKey(),
  webhookSecret: process.env.GITHUB_WEBHOOK_SECRET || "",
  // Account linking: the App's "Request user authorization (OAuth) during installation" setting.
  // We confirm through GitHub sign-in that the installer can really see the installation.
  clientId: process.env.GITHUB_CLIENT_ID || "",
  clientSecret: process.env.GITHUB_CLIENT_SECRET || "",
  appSlug: process.env.GITHUB_APP_SLUG || "detectline",
  // Tests can point this at a fake GitHub (OAuth) address
  webUrl: process.env.GITHUB_WEB_URL || "https://github.com",
  // Optional allowlist: only triggers from these installations are handled (comma-separated ids; empty = all)
  allowedInstallations: (process.env.GITHUB_ALLOWED_INSTALLATIONS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map(Number),
};

// Note: defaults use || rather than ??. A line left empty in .env like "CONTACT_FROM=" comes in as
// an empty string (""); ?? treats that as set and doesn't fall back to the default.
export const env = {
  port: Number(process.env.PORT || 4000),
  databaseUrl: required("DATABASE_URL"),
  redisUrl: required("REDIS_URL"),
  internalToken: required("INTERNAL_API_TOKEN"),
  // A long random value for signing sessions
  authSecret: required("BETTER_AUTH_SECRET"),

  // The site allowed to call the api from the browser (CORS)
  webOrigin: process.env.WEB_ORIGIN || "http://localhost:3000",
  // true behind a proxy/load balancer in production: reads the real IP from X-Forwarded-For
  trustProxy: process.env.TRUST_PROXY === "true",

  // Contact form email. With SMTP_HOST empty messages are only printed to the console (development).
  smtp: {
    host: process.env.SMTP_HOST || "",
    port: Number(process.env.SMTP_PORT || 587),
    secure: process.env.SMTP_SECURE === "true",
    user: process.env.SMTP_USER || "",
    pass: process.env.SMTP_PASS || "",
  },
  // Test account passwords and Vercel protection secrets are encrypted with this key (AES-256-GCM).
  // Base64 of 32 bytes: `openssl rand -base64 32`. These features are off when empty.
  // To change it, put the old one in SECRETS_KEY_PREVIOUS and run scripts/rotate-secrets.ts.
  secretsKey: process.env.SECRETS_KEY || "",
  // Old keys (comma-separated): only for decrypting old values (secrets.ts)
  secretsKeyPrevious: process.env.SECRETS_KEY_PREVIOUS || "",
  // Whether the run endpoints are on (RUNS_ENABLED=true; the example env files turn it on).
  runsEnabled: process.env.RUNS_ENABLED === "true",
  // Must match RUN_TIMEOUT_MS in the worker. If a "running" run doesn't send a result within this
  // time + 2 minutes, the sweeper marks it "error" (worker crashed, connection lost...).
  runTimeoutMs: Number(process.env.RUN_TIMEOUT_MS || 5 * 60 * 1000),
  // A run that waits this long in the queue without starting also becomes "error" (Redis data lost etc.)
  runQueuedTimeoutMs: Number(process.env.RUN_QUEUED_TIMEOUT_MS || 6 * 60 * 60 * 1000),

  // Abuse limits
  // true: users who haven't verified their email can't sign in
  requireEmailVerification: process.env.REQUIRE_EMAIL_VERIFICATION !== "false",

  // GitHub App. /webhooks/github opens when all three values are set.
  github,
  githubEnabled: Boolean(github.appId && github.privateKey && github.webhookSecret),
  // Estimated model cost of a test on Haiku (USD) until a project has history (src/costs.ts)
  defaultRunEstimateUsd: Number(process.env.DEFAULT_RUN_ESTIMATE_USD || 0.05),
  // A single test stops when it would spend more than this on the model (USD)
  maxRunCostUsd: Number(process.env.MAX_RUN_COST_USD || 1),

  // Monitoring alerts (monitor.ts): worker crash, stuck queue, rising errors. Log only when empty.
  alertEmail: process.env.ALERT_EMAIL || "",
  // Admin panel (admin/guard.ts). The panel opens when all three are set; if any is empty /admin doesn't exist.
  //   ADMIN_EMAILS      emails of admin accounts (comma-separated). There's no "admin" role in the
  //                     database, so nobody can make themselves admin through an app bug.
  //   ADMIN_URL_KEY     the panel's secret path (/admin/<key>), at least 32 characters
  //   ADMIN_ALLOWED_IPS (optional) only from these IPs (comma-separated)
  adminEmails: (process.env.ADMIN_EMAILS || "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean),
  adminUrlKey: process.env.ADMIN_URL_KEY || "",
  adminAllowedIps: (process.env.ADMIN_ALLOWED_IPS || "")
    .split(",")
    .map((e) => e.trim())
    .filter(Boolean),
  contactFrom: process.env.CONTACT_FROM || process.env.SMTP_USER || "contact@detectline.ai",
  // Directory on disk for the screenshots the worker uploads on failures
  screenshotsDir: path.resolve(
    process.env.SCREENSHOTS_DIR || fileURLToPath(new URL("../data/screenshots", import.meta.url)),
  ),
  // Masked videos of runs that found a problem or couldn't finish (WebM)
  videosDir: path.resolve(
    process.env.VIDEOS_DIR || fileURLToPath(new URL("../data/videos", import.meta.url)),
  ),
  // Directory for the masked training traces the worker uploads for the fine-tuning dataset
  tracesDir: path.resolve(
    process.env.TRACES_DIR || fileURLToPath(new URL("../data/traces", import.meta.url)),
  ),
  // Durable storage for training traces (Cloudflare R2). On when all are set (trace-store.ts).
  // Without R2_ENDPOINT it's built from the account id.
  // Daily database backup (db-backup.ts): on by default when R2 is configured
  backup: {
    enabled: process.env.BACKUP_ENABLED !== "false",
    // Falls back to R2_BUCKET (with the backups/db/ prefix)
    bucket: process.env.BACKUP_BUCKET || "",
    // A separate R2 key for the backup bucket (falls back to R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY)
    accessKeyId: process.env.BACKUP_ACCESS_KEY_ID || "",
    secretAccessKey: process.env.BACKUP_SECRET_ACCESS_KEY || "",
    retentionDays: Number(process.env.BACKUP_RETENTION_DAYS || 30),
    // 0 = 00:00 UTC (03:00 İstanbul)
    hourUtc: Number(process.env.BACKUP_HOUR_UTC || 0),
    pgDumpPath: process.env.PG_DUMP_PATH || "pg_dump",
  },
  r2: {
    bucket: process.env.R2_BUCKET || "",
    accessKeyId: process.env.R2_ACCESS_KEY_ID || "",
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY || "",
    endpoint:
      process.env.R2_ENDPOINT ||
      (process.env.R2_ACCOUNT_ID
        ? `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`
        : ""),
  },
  // Fallback Anthropic key for teams that haven't added their own. Leave empty on a shared server so
  // every team runs on its own key; set it on a self-hosted install to skip the per-team step.
};
