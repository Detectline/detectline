/**
 * Downloads training traces from R2 to a local directory (for the worker's export-dataset command).
 * Traces already in the directory aren't downloaded again. Traces collected before a repository
 * opted out are downloaded too (usable per the privacy policy).
 *
 *   pnpm --filter @detectline/api pull-traces --out ./traces [--repo <repoId>]
 *   Prod: docker compose -f docker-compose.prod.yml run --rm -v "$PWD/traces:/out" api \
 *           npx tsx scripts/pull-traces.ts --out /out
 *
 * Then: pnpm --filter @detectline/worker export-dataset --traces ./traces --out ./dataset
 */
import { mkdir, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { getTrace, listTraceKeys, traceStoreEnabled } from "../src/trace-store";

const { values } = parseArgs({
  options: { out: { type: "string" }, repo: { type: "string" } },
});
if (!values.out) {
  console.error("Usage: pull-traces --out <dir> [--repo <repoId>]");
  process.exit(1);
}
if (!traceStoreEnabled()) {
  console.error(
    "R2 isn't configured (R2_BUCKET, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_ACCOUNT_ID)",
  );
  process.exit(1);
}

await mkdir(values.out, { recursive: true });
const have = new Set(await readdir(values.out));
const keys = await listTraceKeys(values.repo ? `traces/${values.repo}/` : "traces/");
let pulled = 0;
let skipped = 0;
for (const key of keys) {
  const [, repo, file] = key.split("/");
  if (!repo || !file?.endsWith(".jsonl")) continue;
  if (have.has(file)) {
    skipped += 1;
    continue;
  }
  await writeFile(path.join(values.out, file), await getTrace(key), "utf8");
  pulled += 1;
}
console.error(`[pull-traces] ${keys.length} traces: ${pulled} downloaded, ${skipped} skipped`);
process.exit(0);
