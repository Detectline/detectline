/**
 * README badge: the result of the project's latest test.
 *
 * Which test: the latest test of the live site (scheduled or started through the API, i.e. not tied
 * to a pull request); if the project has none, the latest pull request test. Running and cancelled
 * tests don't count.
 *
 * Privacy: the badge opens with an unguessable token, not the repository name (so private
 * repositories' results don't leak). Only people with the project settings permission create,
 * regenerate or turn off the token.
 */
import { randomBytes } from "node:crypto";
import { and, desc, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import { db } from "../db/client";
import { repoSettings, runs } from "../db/schema";
import { type BadgeState, badgeStateOf } from "./svg";

export const BADGE_TOKEN_RE = /^[A-Za-z0-9_-]{24}$/;

export const newBadgeToken = () => randomBytes(18).toString("base64url");

const FINISHED = ["passed", "failed", "error", "incomplete"];

async function latestStatus(repoId: number, pr: boolean): Promise<string | null> {
  const [r] = await db
    .select({ status: runs.status })
    .from(runs)
    .where(
      and(
        eq(runs.repoId, repoId),
        inArray(runs.status, FINISHED),
        pr ? isNotNull(runs.prNumber) : isNull(runs.prNumber),
      ),
    )
    .orderBy(desc(runs.createdAt))
    .limit(1);
  return r?.status ?? null;
}

/** Badge status for the token's project; null if the token is invalid. */
export async function badgeForToken(token: string): Promise<BadgeState | null> {
  if (!BADGE_TOKEN_RE.test(token)) return null;
  const [s] = await db
    .select({ repoId: repoSettings.repoId })
    .from(repoSettings)
    .where(eq(repoSettings.badgeToken, token));
  if (!s) return null;
  const live = await latestStatus(s.repoId, false);
  return badgeStateOf(live ?? (await latestStatus(s.repoId, true)));
}
