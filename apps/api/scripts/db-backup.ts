/**
 * Database backups (R2):
 *   pnpm --filter @detectline/api db-backup list                    lists backups
 *   pnpm --filter @detectline/api db-backup now                     takes a backup now
 *   pnpm --filter @detectline/api db-backup download <key> [file]   downloads a backup
 *
 * In production, inside the container:
 *   docker compose -f docker-compose.prod.yml exec api npx tsx scripts/db-backup.ts list
 * Restore steps: docs/ARCHITECTURE.md, "Backups".
 */
import { createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import type { Readable } from "node:stream";
import { backupEnabled, downloadBackup, listBackups, runBackup } from "../src/db-backup";

const [cmd, key, out] = process.argv.slice(2);

if (!backupEnabled()) {
  console.error("Backups are off: R2_* variables missing or BACKUP_ENABLED=false.");
  process.exit(1);
}

const mb = (n: number) => `${(n / 1024 / 1024).toFixed(1)} MB`;

if (cmd === "list") {
  for (const b of await listBackups())
    console.log(`${b.at.toISOString()}  ${mb(b.bytes).padStart(9)}  ${b.key}`);
} else if (cmd === "now") {
  const b = await runBackup();
  console.log(`Uploaded: ${b.key} (${mb(b.bytes)}), old backups deleted: ${b.pruned}`);
} else if (cmd === "download" && key) {
  const file = out ?? key.split("/").pop()!;
  await pipeline((await downloadBackup(key)) as Readable, createWriteStream(file));
  console.log(`İndirildi: ${file}`);
} else {
  console.error("Usage: db-backup list | now | download <key> [file]");
  process.exit(1);
}
process.exit(0);
