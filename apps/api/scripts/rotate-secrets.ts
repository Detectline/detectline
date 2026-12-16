/**
 * Re-encrypts stored secret values with the current SECRETS_KEY (src/secrets-rotation.ts).
 *
 *   pnpm --filter @detectline/api exec tsx scripts/rotate-secrets.ts [--dry-run]
 *   Prod: docker compose -f docker-compose.prod.yml run --rm api npx tsx scripts/rotate-secrets.ts
 *
 * First put the new key in SECRETS_KEY and the old one in SECRETS_KEY_PREVIOUS, and restart the api.
 * Values that can't be decrypted (no key matches) are listed and the command exits with 1.
 */
import { db } from "../src/db/client";
import { rotateSecrets } from "../src/secrets-rotation";
import { currentKeyId } from "../src/secrets";

const dryRun = process.argv.includes("--dry-run");
if (!currentKeyId()) {
  console.error("SECRETS_KEY isn't set.");
  process.exit(1);
}
const report = await rotateSecrets({ dryRun });
console.log(
  `${dryRun ? "[dry run] " : ""}Key ${currentKeyId()}: ${report.rotated} values re-encrypted, ${report.current} already current, ${report.failed.length} could not be decrypted.`,
);
for (const f of report.failed) console.error(`  ${f.where}: ${f.error}`);
await (db as unknown as { $client?: { end(): Promise<void> } }).$client?.end();
process.exit(report.failed.length ? 1 : 0);
