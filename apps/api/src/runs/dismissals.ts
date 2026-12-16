/**
 * How much to trust "false alarm" marks (pure; no database).
 *
 * A user's mark alone isn't proof: a real problem can be called a false alarm too. A mark isn't
 * trusted when:
 *   - The problem had reproduced in an independent retry when it was marked (dismissedDespiteRepro).
 *   - The same check passed after a code change since the mark: the problem was real and got fixed
 *     (dismissalOverturned).
 *   - The repository's marks are untrustworthy overall (repoTrust): most problems are called false
 *     alarms, or marks are often overturned.
 * Untrusted marks aren't used as "false alarm" labels for training (training-labels.ts) and go to
 * our review (scripts/training-labels.ts).
 */
import type { RunReproduction, StepResult } from "@detectline/shared";
import { checkOfStep } from "./bug-keys";

/** Ids of checks that failed again in the reproduction (bug-keys.ts checkOfStep key). */
export function reproducedKeys(
  steps: StepResult[],
  reproduction: RunReproduction | null | undefined,
): Set<string> {
  const out = new Set<string>();
  if (!reproduction || !["reproduced", "partial"].includes(reproduction.status)) return out;
  for (const c of reproduction.checks ?? []) {
    if (!c.failedAgain) continue;
    const step = steps.find((s) => s.index === c.step);
    const key = step ? checkOfStep(step)?.key : undefined;
    if (key) out.add(key);
  }
  return out;
}

export const TRUST_RULES = {
  /** The ratio rule applies to repositories with this many problems. */
  minBugs: 10,
  /** Marks aren't trusted if more than this share of problems is called a false alarm. */
  maxDismissRate: 0.5,
  /** Marks aren't trusted if this many were overturned (the problem turned out real). */
  maxOverturned: 3,
} as const;

export interface RepoDismissalStats {
  bugs: number;
  dismissed: number;
  overturned: number;
}

export function repoTrust(
  s: RepoDismissalStats,
): { trusted: true } | { trusted: false; reason: string } {
  if (s.overturned >= TRUST_RULES.maxOverturned) {
    return {
      trusted: false,
      reason: `${s.overturned} false-alarm marks turned out to be real bugs`,
    };
  }
  if (s.bugs >= TRUST_RULES.minBugs && s.dismissed / s.bugs > TRUST_RULES.maxDismissRate) {
    return {
      trusted: false,
      reason: `${s.dismissed} of ${s.bugs} bugs marked as false alarms`,
    };
  }
  return { trusted: true };
}

export function dismissalTrusted(
  bug: { dismissedDespiteRepro: boolean; dismissalOverturned: boolean },
  repoTrusted: boolean,
): boolean {
  return repoTrusted && !bug.dismissedDespiteRepro && !bug.dismissalOverturned;
}
