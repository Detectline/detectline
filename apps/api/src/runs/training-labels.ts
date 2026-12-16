/**
 * Run labels for the training dataset (pure; the database part is in scripts/training-labels.ts).
 *
 * A run that found a problem (failed) enters the dataset only if the problem is known to be real
 * (worker: training/dataset.ts). We infer this from the site's later behavior:
 *
 * - false_alarm: one of the run's failed checks is a problem the user marked a false alarm (dismissed)
 *   and that mark is trusted (runs/dismissals.ts). The run never enters the dataset. An untrusted mark
 *   (the problem had reproduced, the mark was later overturned, or the repository's marks are
 *   untrustworthy) gives no label: the run stays unlabeled.
 * - confirmed_bug: all of its failed checks are problems fixed by the same check passing after a code
 *   change (on another commit). The problem was real and got fixed.
 * - unlabeled: the rest (the problem is still open, it was retested and passed on the same commit, a
 *   page problem without a check...). Not certain, so it doesn't enter the dataset.
 *
 * A check that fails and then passes on the same commit isn't a fix but the agent being inconsistent:
 * so the fixing run's commit must differ.
 */
import type { StepResult, TrainingRunLabel } from "@detectline/shared";
import { finalChecks, normTarget } from "./bug-keys";

export interface LabelRun {
  id: string;
  status: string;
  repoId: number | null;
  headSha: string | null;
  steps: StepResult[] | null;
}

export interface LabelBug {
  repoId: number;
  check: string;
  targetNorm: string;
  page: string;
  status: string;
  /** The commit of the fixing run (null if not fixed). */
  fixedSha: string | null;
  /** If dismissed, whether the mark is trusted (runs/dismissals.ts dismissalTrusted). */
  dismissalTrusted?: boolean;
}

export const bugKey = (repoId: number, check: string, targetNorm: string, page: string) =>
  `${repoId}|${check}|${targetNorm}|${page}`;

export function labelRun(run: LabelRun, bugs: Map<string, LabelBug>): TrainingRunLabel | null {
  if (run.status !== "failed" || run.repoId == null || !run.steps) return null;
  const failed = finalChecks(run.steps).filter((c) => !c.ok);
  if (failed.length === 0) return null;
  const found = failed.map((c) =>
    bugs.get(bugKey(run.repoId!, c.check, normTarget(c.target), c.page)),
  );
  const dismissed = found.filter((b) => b?.status === "dismissed");
  if (dismissed.some((b) => b?.dismissalTrusted)) return "false_alarm";
  // An untrusted false-alarm mark: it can't be called either a bug or a false alarm
  if (dismissed.length) return null;
  const allFixedLater = found.every(
    (b) => b?.status === "fixed" && b.fixedSha != null && b.fixedSha !== run.headSha,
  );
  return allFixedLater ? "confirmed_bug" : null;
}
