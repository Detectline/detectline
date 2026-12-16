/**
 * Saved flows: a flow like "Checkout" or "Sign up" is written once in a project and called by name:
 *
 *   PR comment  "@detectline checkout" or "@detectline checkout: also try the SAVE10 coupon"
 *               (what follows the colon is extra instructions; "@detectline mobile checkout" works too)
 *   CLI / API   { project, url, flow: "Checkout" }
 *   MCP         run_test { project, url, flow }
 *
 * Matching is case-insensitive; the name is either the whole comment or followed by ":". So a
 * free-form instruction like "@detectline check the checkout total" doesn't accidentally become a flow.
 */
import { and, asc, eq } from "drizzle-orm";
import { db } from "../db/client";
import { savedFlows } from "../db/schema";

export const MAX_FLOWS_PER_REPO = 20;
/** Starts with a letter or digit; letters, digits, spaces, - and _ ; at most 40 characters */
export const FLOW_NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N} _-]{0,39}$/u;

export const nameKey = (name: string) => name.trim().replace(/\s+/g, " ").toLocaleLowerCase("en");

export type SavedFlow = typeof savedFlows.$inferSelect;

export function listFlows(repoId: number) {
  return db
    .select()
    .from(savedFlows)
    .where(eq(savedFlows.repoId, repoId))
    .orderBy(asc(savedFlows.name));
}

export async function findFlow(repoId: number, name: string): Promise<SavedFlow | null> {
  const [f] = await db
    .select()
    .from(savedFlows)
    .where(and(eq(savedFlows.repoId, repoId), eq(savedFlows.nameKey, nameKey(name))));
  return f ?? null;
}

/**
 * Does the comment's instruction call a saved flow? The name must be alone or in the form
 * "name: extra instructions". The longest name is tried first ("checkout guest" before "checkout").
 */
export function matchFlow<T extends { name: string; nameKey: string }>(
  flows: T[],
  text: string,
): { flow: T; extra: string } | null {
  const t = text.trim().replace(/\s+/g, " ");
  const lower = t.toLocaleLowerCase("en");
  for (const f of [...flows].sort((a, b) => b.nameKey.length - a.nameKey.length)) {
    if (lower.replace(/[.!]+$/, "") === f.nameKey) return { flow: f, extra: "" };
    if (lower.startsWith(`${f.nameKey}:`)) {
      return { flow: f, extra: t.slice(f.nameKey.length + 1).trim() };
    }
  }
  return null;
}

/** The flow's instructions and the extra instructions from the comment (if any). */
export const flowInstructions = (f: Pick<SavedFlow, "instructions">, extra = "") =>
  extra ? `${f.instructions}\n\nAlso: ${extra}`.slice(0, 2000) : f.instructions;
