/**
 * Produces the label file for the training dataset: `{ "<runId>": "confirmed_bug" | "false_alarm" }`
 * (rules: src/runs/training-labels.ts). With this file the worker's export-dataset command also
 * includes runs that found problems (--labels).
 *
 *   pnpm --filter @detectline/api training-labels > labels.json
 *   Prod: docker compose -f docker-compose.prod.yml run --rm -T api npx tsx scripts/training-labels.ts > labels.json
 *
 * Labels go to stdout (JSON); the summary and repositories to review go to stderr.
 * False-alarm marks aren't always trusted (src/runs/dismissals.ts): an untrusted mark gives no label.
 */
import { eq } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { TrainingRunLabels, type TrainingRunLabel } from "@detectline/shared";
import { db } from "../src/db/client";
import { knownBugs, runs } from "../src/db/schema";
import { bugKey, labelRun, type LabelBug } from "../src/runs/training-labels";
import { dismissalTrusted, repoTrust, type RepoDismissalStats } from "../src/runs/dismissals";

const fixer = alias(runs, "fixer");
const bugRows = await db
  .select({
    repoId: knownBugs.repoId,
    check: knownBugs.check,
    targetNorm: knownBugs.targetNorm,
    page: knownBugs.page,
    status: knownBugs.status,
    fixedSha: fixer.headSha,
    dismissedDespiteRepro: knownBugs.dismissedDespiteRepro,
    dismissalOverturned: knownBugs.dismissalOverturned,
  })
  .from(knownBugs)
  .leftJoin(fixer, eq(fixer.id, knownBugs.fixedRunId));

// Mark statistics per repository: repositories whose marks are untrustworthy overall
const stats = new Map<number, RepoDismissalStats>();
for (const b of bugRows) {
  const s = stats.get(b.repoId) ?? { bugs: 0, dismissed: 0, overturned: 0 };
  s.bugs += 1;
  if (b.status === "dismissed") s.dismissed += 1;
  if (b.dismissalOverturned) s.overturned += 1;
  stats.set(b.repoId, s);
}
const untrustedRepos = new Map<number, string>();
for (const [repoId, s] of stats) {
  const t = repoTrust(s);
  if (!t.trusted) untrustedRepos.set(repoId, t.reason);
}

const bugs = new Map<string, LabelBug>(
  bugRows.map((b) => [
    bugKey(b.repoId, b.check, b.targetNorm, b.page),
    { ...b, dismissalTrusted: dismissalTrusted(b, !untrustedRepos.has(b.repoId)) },
  ]),
);
const untrustedMarks = bugRows.filter(
  (b) => b.status === "dismissed" && !dismissalTrusted(b, !untrustedRepos.has(b.repoId)),
).length;

const failed = await db
  .select({
    id: runs.id,
    status: runs.status,
    repoId: runs.repoId,
    headSha: runs.headSha,
    steps: runs.steps,
  })
  .from(runs)
  .where(eq(runs.status, "failed"));

const labels: Record<string, TrainingRunLabel> = {};
const counts = { confirmed_bug: 0, false_alarm: 0, unlabeled: 0 };
for (const r of failed) {
  if (r.repoId == null) continue;
  const label = labelRun(r, bugs);
  if (label) {
    labels[r.id] = label;
    counts[label] += 1;
  } else counts.unlabeled += 1;
}
// The file must match the schema the worker expects
TrainingRunLabels.parse(labels);
process.stdout.write(`${JSON.stringify(labels, null, 2)}\n`);
console.error(
  `[training-labels] ${failed.length} runs that found problems: ${counts.confirmed_bug} confirmed_bug, ` +
    `${counts.false_alarm} false_alarm, ${counts.unlabeled} unlabeled; ` +
    `${untrustedMarks} false-alarm marks not trusted`,
);
for (const [repoId, reason] of untrustedRepos) {
  console.error(`[training-labels] review: repository ${repoId} marks are untrustworthy (${reason})`);
}
process.exit(0);
