/**
 * Account deletion (KVKK/GDPR). People delete their own account; before that, teams they own must be
 * resolved:
 *
 *   - Other members in the team        → transfer ownership first (POST /me/team/transfer)
 *   - They're the only member, but a   → remove the GitHub installation first (so projects aren't orphaned)
 *     GitHub installation is linked
 *   - They're the only member and the team is empty → the team is deleted with the account
 *
 * Deleted: the user, their sessions, linked accounts (GitHub, password), team memberships, join
 * requests and empty teams. Kept: the teams' runs (they belong to the team); the person's name in
 * them becomes empty (onDelete: "set null" in schema.ts).
 */
import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { lockTeam } from "../costs";
import { db } from "../db/client";
import { user } from "../db/auth-schema";
import { githubInstallations, teamMembers, teams } from "../db/schema";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export type DeletionBlocker = {
  teamId: string;
  teamName: string;
  reason: "has_members" | "has_installations";
};

/** Teams the person owns and what blocks deleting the account. */
export async function deletionPlan(
  userId: string,
  q: Tx | typeof db = db,
): Promise<{ blockers: DeletionBlocker[]; teamsToDelete: { id: string; name: string }[] }> {
  const owned = await q
    .select({ id: teams.id, name: teams.name })
    .from(teamMembers)
    .innerJoin(teams, eq(teams.id, teamMembers.teamId))
    .where(and(eq(teamMembers.userId, userId), eq(teamMembers.role, "owner")));
  if (owned.length === 0) return { blockers: [], teamsToDelete: [] };
  const ids = owned.map((t) => t.id);

  const [others, installs] = await Promise.all([
    q
      .select({ teamId: teamMembers.teamId, n: sql<number>`count(*)::int` })
      .from(teamMembers)
      .where(and(inArray(teamMembers.teamId, ids), ne(teamMembers.userId, userId)))
      .groupBy(teamMembers.teamId),
    q
      .select({ teamId: githubInstallations.teamId, n: sql<number>`count(*)::int` })
      .from(githubInstallations)
      .where(inArray(githubInstallations.teamId, ids))
      .groupBy(githubInstallations.teamId),
  ]);
  const count = (rows: { teamId: string | null; n: number }[], id: string) =>
    rows.find((r) => r.teamId === id)?.n ?? 0;

  const blockers: DeletionBlocker[] = [];
  const teamsToDelete: { id: string; name: string }[] = [];
  for (const t of owned) {
    if (count(others, t.id) > 0) {
      blockers.push({ teamId: t.id, teamName: t.name, reason: "has_members" });
    } else if (count(installs, t.id) > 0) {
      blockers.push({ teamId: t.id, teamName: t.name, reason: "has_installations" });
    } else {
      teamsToDelete.push(t);
    }
  }
  return { blockers, teamsToDelete };
}

/**
 * Deletes the account. If anything blocks it nothing is deleted and the blockers are returned. The
 * plan is recomputed inside the transaction: if someone joins a team in between, deletion stops.
 */
export async function deleteAccount(userId: string): Promise<{ blockers: DeletionBlocker[] }> {
  return db.transaction(async (tx) => {
    // Two deletion requests from the same person shouldn't run at once
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`account-delete:${userId}`}))`);
    // No test starts on the owned teams meanwhile
    const owned = await tx
      .select({ id: teamMembers.teamId })
      .from(teamMembers)
      .where(and(eq(teamMembers.userId, userId), eq(teamMembers.role, "owner")))
      .orderBy(teamMembers.teamId);
    for (const t of owned) await lockTeam(tx, t.id);
    const { blockers, teamsToDelete } = await deletionPlan(userId, tx);
    if (blockers.length) return { blockers };
    if (teamsToDelete.length) {
      await tx.delete(teams).where(
        inArray(
          teams.id,
          teamsToDelete.map((t) => t.id),
        ),
      );
    }
    await tx.delete(user).where(eq(user.id, userId));
    return { blockers: [] };
  });
}
