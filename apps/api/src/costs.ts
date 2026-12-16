/**
 * What tests cost on the team's own Anthropic key.
 *
 * Every test records its model cost (`runs.cost_usd`, from token usage). Before a test starts we
 * estimate it from the project's recent tests; the estimate is counted against the team's and the
 * member's monthly limits until the test reports what it actually spent (`runs.reserved_usd`), and
 * each test stops if it would spend more than MAX_RUN_COST_USD.
 */
import { and, desc, eq, isNotNull, sql } from "drizzle-orm";
import { ModelTier, PRICE_MULTIPLIER } from "@detectline/shared";
import { db } from "./db/client";
import { runs } from "./db/schema";
import { env } from "./env";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

const round6 = (n: number) => Math.round(n * 1e6) / 1e6;

/** Unknown or empty values count as Haiku. */
export const tierOf = (value: string | null | undefined): ModelTier => {
  const t = ModelTier.safeParse(value);
  return t.success ? t.data : "haiku";
};
const mult = (tier: string | null | undefined) => PRICE_MULTIPLIER[tierOf(tier)];

/** Default estimate for a project without enough history (scaled by the model's price). */
export const estimateFor = (tier?: string | null) =>
  round6(Math.min(env.maxRunCostUsd, env.defaultRunEstimateUsd * mult(tier)));

/** Tests needed before the estimate comes from history, and how many are looked at. */
export const HISTORY_MIN_RUNS = 5;
export const HISTORY_MAX_RUNS = 20;
/** Headroom on top of the 90th percentile of recent costs. */
const HISTORY_HEADROOM = 1.25;

/**
 * Estimate from recent costs (pure). null with fewer than HISTORY_MIN_RUNS costs. The 90th
 * percentile plus 25%, rounded up to the cent, never above the per-test budget.
 */
export function estimateFromHistory(costs: number[], tier?: string | null): number | null {
  const xs = costs.filter((c) => Number.isFinite(c) && c > 0).sort((a, b) => a - b);
  if (xs.length < HISTORY_MIN_RUNS) return null;
  const p90 = xs[Math.min(xs.length - 1, Math.ceil(xs.length * 0.9) - 1)]!;
  const est = Math.ceil(p90 * HISTORY_HEADROOM * 100 - 1e-9) / 100;
  return round6(Math.min(env.maxRunCostUsd, Math.max(0.01, est, estimateFor(tier) / 10)));
}

/** Estimate for a project's next test on this model: from its recent tests, else the default. */
export async function estimateForRepo(
  repoId: number,
  tier?: string | null,
): Promise<{ estimateUsd: number; basedOnRuns: number }> {
  const rows = await db
    .select({ cost: runs.costUsd })
    .from(runs)
    .where(
      and(
        eq(runs.repoId, repoId),
        eq(runs.modelTier, tierOf(tier)),
        sql`${runs.status} in ('passed', 'failed', 'incomplete')`,
        isNotNull(runs.costUsd),
      ),
    )
    .orderBy(desc(runs.createdAt))
    .limit(HISTORY_MAX_RUNS);
  const costs = rows.map((r) => Number(r.cost ?? 0));
  const fromHistory = estimateFromHistory(costs, tier);
  return fromHistory === null
    ? { estimateUsd: estimateFor(tier), basedOnRuns: 0 }
    : { estimateUsd: fromHistory, basedOnRuns: costs.filter((c) => c > 0).length };
}

/** The most a single test may spend on the model before it stops. */
export const modelBudgetFor = (_estimateUsd?: number) => round6(env.maxRunCostUsd);

/** Two tests of the same team don't pass the monthly limit checks at the same time. */
export async function lockTeam(tx: Tx, teamId: string) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`limits:team:${teamId}`}))`);
}

/**
 * Counts the estimate against the monthly limits until the test reports its real cost. Called in
 * the same transaction as the limit checks.
 */
export async function holdEstimate(tx: Tx, input: { runId: string; amountUsd: number }) {
  await tx.update(runs).set({ reservedUsd: input.amountUsd }).where(eq(runs.id, input.runId));
}
