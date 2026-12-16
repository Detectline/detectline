/**
 * Monthly spending limits per member.
 *
 * Spending is the Anthropic API cost on the team's key, attributed to whoever approved the test
 * (runs.triggered_by_user_id). Finished tests count what they cost, running ones their estimate.
 * The month starts on the 1st in Istanbul time (as on the dashboard).
 *
 * A team can also have a monthly limit (teams.monthly_limit_usd): the total of all tests started
 * this month. Once reached no test starts whoever approves (scheduled tests and the API included);
 * the owner raises the limit on the Usage page.
 *
 * The owner has no limit. Once a person's limit is reached their approvals don't start tests; a
 * higher role (moderator or owner for a member, owner for a moderator) must approve (github/decisions.ts).
 */
import { and, eq, gte, sql } from "drizzle-orm";
import { db } from "../db/client";
import { runs, teamMembers, teams } from "../db/schema";
import { isTeamRole, type TeamRole } from "./roles";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Db = Tx | typeof db;

/** What a test counts as: its estimate while it runs, then what it actually cost. */
export const SPENT = sql`case when ${runs.status} in ('queued', 'running')
  then coalesce(${runs.reservedUsd}, 0) else coalesce(${runs.costUsd}, 0) end`;

const round6 = (n: number) => Math.round(n * 1e6) / 1e6;

/** Start of this month (00:00 on the 1st, Istanbul time). */
export function monthStart(now = new Date()): Date {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Istanbul",
    year: "numeric",
    month: "2-digit",
  }).formatToParts(now);
  const year = Number(parts.find((p) => p.type === "year")!.value);
  const month = Number(parts.find((p) => p.type === "month")!.value);
  // Istanbul is UTC+3 (no DST): 00:00 on the 1st in Istanbul = 21:00 UTC the day before
  return new Date(Date.UTC(year, month - 1, 1, 0, 0, 0) - 3 * 3_600_000);
}

/** The amount of tests the person approved in this team this month (cost or held estimate). */
export async function spentThisMonth(
  teamId: string,
  userId: string,
  tx: Db = db,
  now = new Date(),
): Promise<number> {
  const [row] = await tx
    .select({
      sum: sql<string>`coalesce(sum(${SPENT}), 0)`,
    })
    .from(runs)
    .where(
      and(
        eq(runs.teamId, teamId),
        eq(runs.triggeredByUserId, userId),
        gte(runs.createdAt, monthStart(now)),
      ),
    );
  return round6(Number(row?.sum ?? 0));
}

/** Everyone's spending in the team this month (Team page). */
export async function teamSpendThisMonth(teamId: string, now = new Date()) {
  const rows = await db
    .select({
      userId: runs.triggeredByUserId,
      sum: sql<string>`coalesce(sum(${SPENT}), 0)`,
    })
    .from(runs)
    .where(and(eq(runs.teamId, teamId), gte(runs.createdAt, monthStart(now))))
    .groupBy(runs.triggeredByUserId);
  return new Map(
    rows.filter((r) => r.userId).map((r) => [r.userId!, round6(Number(r.sum))] as const),
  );
}

export type LimitCheck =
  { ok: true } | { ok: false; role: TeamRole; limitUsd: number; spentUsd: number };

/**
 * Can this person approve a test of this amount? Called in the same transaction as the estimate
 * hold, after the team lock is taken (so two concurrent approvals can't exceed the limit together).
 */
export async function checkMemberLimit(
  tx: Tx,
  input: { teamId: string; userId: string; amountUsd: number },
  now = new Date(),
): Promise<LimitCheck> {
  const [m] = await tx
    .select({ role: teamMembers.role, limit: teamMembers.monthlyLimitUsd })
    .from(teamMembers)
    .where(and(eq(teamMembers.teamId, input.teamId), eq(teamMembers.userId, input.userId)));
  if (!m || !isTeamRole(m.role) || m.role === "owner" || m.limit === null) return { ok: true };
  const spentUsd = await spentThisMonth(input.teamId, input.userId, tx, now);
  if (round6(spentUsd + input.amountUsd) <= m.limit) return { ok: true };
  return { ok: false, role: m.role, limitUsd: m.limit, spentUsd };
}

/** Who must approve once the limit is reached (posted on the PR). */
export const higherRoleText = (role: TeamRole) =>
  role === "member" ? "a moderator or the team owner" : "the team owner";

/** The amount of all tests the team started this month (cost or held estimate). */
export async function teamSpentThisMonth(
  teamId: string,
  tx: Db = db,
  now = new Date(),
): Promise<number> {
  const [row] = await tx
    .select({
      sum: sql<string>`coalesce(sum(${SPENT}), 0)`,
    })
    .from(runs)
    .where(and(eq(runs.teamId, teamId), gte(runs.createdAt, monthStart(now))));
  return round6(Number(row?.sum ?? 0));
}

export type TeamLimitCheck = { ok: true } | { ok: false; limitUsd: number; spentUsd: number };

/**
 * Does this amount fit in the team's monthly limit? Like the member limit, called after the team
 * lock is taken, in the same transaction as the estimate hold.
 */
export async function checkTeamLimit(
  tx: Tx,
  input: { teamId: string; amountUsd: number },
  now = new Date(),
): Promise<TeamLimitCheck> {
  const [t] = await tx
    .select({ limit: teams.monthlyLimitUsd })
    .from(teams)
    .where(eq(teams.id, input.teamId));
  if (!t || t.limit === null) return { ok: true };
  const spentUsd = await teamSpentThisMonth(input.teamId, tx, now);
  if (round6(spentUsd + input.amountUsd) <= t.limit) return { ok: true };
  return { ok: false, limitUsd: t.limit, spentUsd };
}
