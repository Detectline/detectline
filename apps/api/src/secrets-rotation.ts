/**
 * Re-encrypts stored secret values with the current SECRETS_KEY (key rotation).
 * Each value is decrypted with its own context and encrypted with the same context; values already
 * encrypted with the current key are skipped, so the command is safe to run again.
 *
 * When a new encrypted column is added it must be added to COLUMNS too (secrets-rotation.db.test.ts
 * checks that every *Enc column in the schema is here).
 */
import { and, eq, isNotNull } from "drizzle-orm";
import { db } from "./db/client";
import { repoSettings, teams, testAccounts } from "./db/schema";
import { decryptSecret, encryptSecret, needsRotation } from "./secrets";

type RepoColumn =
  | "vercelBypassEnc"
  | "basicAuthPassEnc"
  | "cfAccessSecretEnc"
  | "slackWebhookEnc"
  | "discordWebhookEnc"
  | "teamsWebhookEnc"
  | "linearKeyEnc"
  | "jiraTokenEnc";

/** Encrypted columns in repo_settings and their contexts (same as routes/access.ts, notify.ts). */
export const REPO_COLUMNS: Record<RepoColumn, (repoId: number) => string> = {
  vercelBypassEnc: (r) => `vercel_bypass:${r}`,
  basicAuthPassEnc: (r) => `basic_auth:${r}`,
  cfAccessSecretEnc: (r) => `cf_access:${r}`,
  slackWebhookEnc: (r) => `slack_webhook:${r}`,
  discordWebhookEnc: (r) => `discord_webhook:${r}`,
  teamsWebhookEnc: (r) => `teams_webhook:${r}`,
  linearKeyEnc: (r) => `linear_key:${r}`,
  jiraTokenEnc: (r) => `jira_token:${r}`,
};

export interface RotationReport {
  rotated: number;
  current: number;
  failed: { where: string; error: string }[];
}

export async function rotateSecrets(opts: { dryRun?: boolean } = {}): Promise<RotationReport> {
  const report: RotationReport = { rotated: 0, current: 0, failed: [] };
  const redo = (stored: string, context: string, where: string): string | null => {
    if (!needsRotation(stored)) {
      report.current++;
      return null;
    }
    try {
      const next = encryptSecret(decryptSecret(stored, context), context);
      report.rotated++;
      return next;
    } catch (err) {
      report.failed.push({ where, error: (err as Error).message });
      return null;
    }
  };

  for (const [col, context] of Object.entries(REPO_COLUMNS) as [
    RepoColumn,
    (r: number) => string,
  ][]) {
    const rows = await db
      .select({ repoId: repoSettings.repoId, value: repoSettings[col] })
      .from(repoSettings)
      .where(isNotNull(repoSettings[col]));
    for (const r of rows) {
      const next = redo(r.value!, context(r.repoId), `repo_settings.${col} repo ${r.repoId}`);
      if (next && !opts.dryRun) {
        await db
          .update(repoSettings)
          .set({ [col]: next })
          .where(and(eq(repoSettings.repoId, r.repoId), eq(repoSettings[col], r.value!)));
      }
    }
  }

  const accounts = await db
    .select({ id: testAccounts.id, repoId: testAccounts.repoId, value: testAccounts.passwordEnc })
    .from(testAccounts);
  for (const a of accounts) {
    const next = redo(a.value, `test_account:${a.repoId}:${a.id}`, `test_accounts ${a.id}`);
    if (next && !opts.dryRun) {
      await db
        .update(testAccounts)
        .set({ passwordEnc: next })
        .where(and(eq(testAccounts.id, a.id), eq(testAccounts.passwordEnc, a.value)));
    }
  }
  // Teams' Anthropic keys (teams/model-key.ts)
  const keys = await db
    .select({ id: teams.id, value: teams.anthropicKeyEnc })
    .from(teams)
    .where(isNotNull(teams.anthropicKeyEnc));
  for (const t of keys) {
    const next = redo(t.value!, `anthropic_key:${t.id}`, `teams.anthropic_key_enc ${t.id}`);
    if (next && !opts.dryRun) {
      await db
        .update(teams)
        .set({ anthropicKeyEnc: next })
        .where(and(eq(teams.id, t.id), eq(teams.anthropicKeyEnc, t.value!)));
    }
  }
  return report;
}
