/**
 * GitHub identity -> Detectline user and team membership.
 *
 * Matching uses GitHub's numeric user id (usernames can change): when a person links GitHub to their
 * Detectline account or signs in with GitHub, Better Auth writes provider_id = 'github',
 * account_id = numeric id to the `account` table. Usernames are for display only (github_logins).
 */
import { and, eq, sql } from "drizzle-orm";
import { db } from "../db/client";
import { account, user } from "../db/auth-schema";
import {
  githubInstallations,
  githubLogins,
  teamJoinRequests,
  teamMembers,
  teams,
} from "../db/schema";
import { policyOf, type ApprovalPolicy } from "./approval-gate";
import { isTeamRole, type TeamRole } from "./roles";

/** The Detectline user linked to this GitHub account; null if none. */
export async function userForGithubId(githubId: number): Promise<string | null> {
  const [row] = await db
    .select({ userId: account.userId })
    .from(account)
    .where(and(eq(account.providerId, "github"), eq(account.accountId, String(githubId))));
  return row?.userId ?? null;
}

/** The member, if this GitHub account is linked to a member of the team; null otherwise. */
export async function memberForGithubId(
  teamId: string,
  githubId: number,
): Promise<{ userId: string; role: TeamRole } | null> {
  const [row] = await db
    .select({ userId: teamMembers.userId, role: teamMembers.role })
    .from(account)
    .innerJoin(teamMembers, eq(teamMembers.userId, account.userId))
    .where(
      and(
        eq(account.providerId, "github"),
        eq(account.accountId, String(githubId)),
        eq(teamMembers.teamId, teamId),
      ),
    );
  return row && isTeamRole(row.role) ? { userId: row.userId, role: row.role } : null;
}

/** Writes the last seen username for the numeric id (for display; errors are swallowed). */
export async function rememberGithubLogin(githubId: number, login: string): Promise<void> {
  await db
    .insert(githubLogins)
    .values({ githubId, login, updatedAt: new Date() })
    .onConflictDoUpdate({
      target: githubLogins.githubId,
      set: { login, updatedAt: new Date() },
    })
    .catch(() => {});
}

/** The user's linked GitHub account (id and known username); null if not linked. */
export async function githubOfUser(
  userId: string,
): Promise<{ githubId: number; login: string | null; accountRowId: string } | null> {
  const [row] = await db
    .select({ id: account.id, accountId: account.accountId, login: githubLogins.login })
    .from(account)
    .leftJoin(githubLogins, sql`${githubLogins.githubId}::text = ${account.accountId}`)
    .where(and(eq(account.userId, userId), eq(account.providerId, "github")));
  return row
    ? { githubId: Number(row.accountId), login: row.login ?? null, accountRowId: row.id }
    : null;
}

/**
 * The installation's linked team and approval setting; null if not linked. Nobody can join a
 * personal account, so there "request" (join request) behaves like "members": only the owner approves.
 */
export async function teamOfInstallation(
  installationId: number,
): Promise<{ teamId: string; name: string; policy: ApprovalPolicy } | null> {
  const [row] = await db
    .select({
      teamId: teams.id,
      name: teams.name,
      policy: teams.approvalPolicy,
      personal: teams.personal,
    })
    .from(githubInstallations)
    .innerJoin(teams, eq(teams.id, githubInstallations.teamId))
    .where(eq(githubInstallations.id, installationId));
  if (!row) return null;
  const policy = policyOf(row.policy);
  return {
    teamId: row.teamId,
    name: row.name,
    policy: row.personal && policy === "request" ? "members" : policy,
  };
}

/**
 * Opens a join request (no new one if the same person has one pending). If newly opened, returns
 * the emails of the owners and moderators to notify.
 */
export async function openJoinRequest(input: {
  teamId: string;
  userId: string;
  githubLogin: string;
  repoFullName: string;
  prNumber: number;
}): Promise<{ created: boolean; notify: string[] }> {
  // Nobody can join a personal account
  const [t] = await db
    .select({ personal: teams.personal })
    .from(teams)
    .where(eq(teams.id, input.teamId));
  if (!t || t.personal) return { created: false, notify: [] };
  const already = await db
    .select({ userId: teamMembers.userId })
    .from(teamMembers)
    .where(and(eq(teamMembers.teamId, input.teamId), eq(teamMembers.userId, input.userId)));
  if (already.length) return { created: false, notify: [] };
  const inserted = await db
    .insert(teamJoinRequests)
    .values({ ...input, status: "pending" })
    .onConflictDoNothing()
    .returning({ id: teamJoinRequests.id });
  if (!inserted.length) return { created: false, notify: [] };
  const admins = await db
    .select({ email: user.email })
    .from(teamMembers)
    .innerJoin(user, eq(user.id, teamMembers.userId))
    .where(
      and(eq(teamMembers.teamId, input.teamId), sql`${teamMembers.role} in ('owner', 'moderator')`),
    );
  return { created: true, notify: admins.map((a) => a.email) };
}
