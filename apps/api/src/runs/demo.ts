/**
 * Demo store (apps/web/public/demo-store): a new team tries Detectline on a ready-made store without
 * connecting GitHub. The store has a deliberate bug (the TEST10 coupon takes 20% off instead of 10%);
 * the test should find it.
 *
 * Runs on the team's Anthropic key like any test. To keep it small: DEMO_LIMIT tests per team,
 * one at a time, and a small model budget.
 */
import { and, count, desc, eq, inArray, sql } from "drizzle-orm";
import { db } from "../db/client";
import { runsBlocked } from "../teams/run-block";
import { runs } from "../db/schema";
import { env } from "../env";
import { hasModelKey } from "../teams/model-key";
import { enqueueRun, insertRun, type NewRun } from "./create";

export const DEMO_LIMIT = 3;
/** A typical demo test on Haiku stays well under this; the test stops if it goes over. */
export const DEMO_MODEL_BUDGET_USD = 0.3;

export const DEMO_FLOW = {
  name: "Demo store checkout",
  instructions:
    "Add the Linen shirt and the Canvas tote to the cart. In the cart, apply the coupon TEST10 and check every amount against the rules written on the cart page. Then go to checkout, fill the form with test data and place the order.",
};

export const demoStoreUrl = () => `${env.webOrigin.replace(/\/$/, "")}/demo-store/index.html`;

export interface DemoState {
  used: number;
  limit: number;
  /** The latest demo test (running or finished); null if none */
  last: { id: string; status: string } | null;
}

export async function demoState(teamId: string): Promise<DemoState> {
  const [[c], [last]] = await Promise.all([
    db
      .select({ n: count() })
      .from(runs)
      .where(and(eq(runs.teamId, teamId), eq(runs.trigger, "demo"))),
    db
      .select({ id: runs.id, status: runs.status })
      .from(runs)
      .where(and(eq(runs.teamId, teamId), eq(runs.trigger, "demo")))
      .orderBy(desc(runs.createdAt))
      .limit(1),
  ]);
  return { used: c?.n ?? 0, limit: DEMO_LIMIT, last: last ?? null };
}

export type StartDemoResult =
  | { ok: true; runId: string; existing: boolean }
  | { ok: false; error: "demo_limit" | "runs_blocked" | "no_model_key" };

/**
 * Starts the demo test. If a demo is running no new one opens; the running one is returned.
 * Counting and inserting happen under the same advisory lock: two concurrent requests can't exceed the limit.
 */
export async function startDemo(teamId: string, userId: string): Promise<StartDemoResult> {
  if (!(await hasModelKey(teamId))) return { ok: false, error: "no_model_key" };
  const input: NewRun = {
    baseUrl: demoStoreUrl(),
    flow: DEMO_FLOW,
    teamId,
    userId,
    trigger: "demo",
    triggeredBy: "demo",
    triggeredByUserId: userId,
    device: "desktop",
    model: "haiku",
    modelBudgetUsd: DEMO_MODEL_BUDGET_USD,
  };
  const decision = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`demo:${teamId}`}))`);
    if (await runsBlocked(teamId, tx)) return "blocked" as const;
    const mine = and(eq(runs.teamId, teamId), eq(runs.trigger, "demo"));
    const [active] = await tx
      .select({ id: runs.id })
      .from(runs)
      .where(and(mine, inArray(runs.status, ["queued", "running"])))
      .limit(1);
    if (active) return { runId: active.id, existing: true } as const;
    const [c] = await tx.select({ n: count() }).from(runs).where(mine);
    if ((c?.n ?? 0) >= DEMO_LIMIT) return null;
    const run = await insertRun(input, tx);
    return { runId: run.id, existing: false } as const;
  });
  if (decision === "blocked") return { ok: false, error: "runs_blocked" };
  if (!decision) return { ok: false, error: "demo_limit" };
  if (!decision.existing) await enqueueRun(decision.runId, input);
  return { ok: true, ...decision };
}
