/**
 * Team invitations.
 *
 * - The link is single-use: once accepted (or cancelled, or expired) it stops working. Acceptance
 *   happens in one transaction with the invitation row locked; the same link can't be accepted twice.
 * - Accepted only with the invited email. With email verification on, an unverified account can't
 *   accept (otherwise someone could sign up with that address and join the team).
 * - The token itself isn't stored, only its SHA-256; links stay unusable even if the database leaks.
 * - A new invitation to the same person cancels the previous pending one.
 */
import { createHash, randomBytes } from "node:crypto";
import { and, desc, eq, gt, isNull, sql } from "drizzle-orm";
import { db } from "../db/client";
import { user } from "../db/auth-schema";
import { teamInvitations, teamMembers, teams } from "../db/schema";
import type { InviteRole } from "./roles";

export const INVITE_TTL_DAYS = 7;

export class TeamError extends Error {
  constructor(
    readonly code: string,
    readonly status = 400,
  ) {
    super(code);
  }
}

export const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");
export const normalizeEmail = (email: string) => email.trim().toLowerCase();

/** Token format in the link (32 bytes base64url). Malformed tokens aren't looked up in the database. */
export const isTokenShape = (token: string) => /^[A-Za-z0-9_-]{43}$/.test(token);

export type InvitationState = "ok" | "invalid" | "revoked" | "accepted" | "expired" | "wrong_email";

/** The invitation's status for this user (pure: doesn't touch the database, tested). */
export function invitationState(
  inv: { email: string; expiresAt: Date; acceptedAt: Date | null; revokedAt: Date | null } | null,
  userEmail: string,
  now = new Date(),
): InvitationState {
  if (!inv) return "invalid";
  if (inv.revokedAt) return "revoked";
  if (inv.acceptedAt) return "accepted";
  if (inv.expiresAt <= now) return "expired";
  if (normalizeEmail(userEmail) !== inv.email) return "wrong_email";
  return "ok";
}

/** New invitation: the previous pending one is cancelled. The raw token for the link is only returned here. */
export async function createInvitation(input: {
  teamId: string;
  email: string;
  role: InviteRole;
  invitedBy: string;
}): Promise<{ id: string; token: string; expiresAt: Date }> {
  const email = normalizeEmail(input.email);
  return db.transaction(async (tx) => {
    const [member] = await tx
      .select({ userId: teamMembers.userId })
      .from(teamMembers)
      .innerJoin(user, eq(user.id, teamMembers.userId))
      .where(and(eq(teamMembers.teamId, input.teamId), sql`lower(${user.email}) = ${email}`));
    if (member) throw new TeamError("already_member", 409);

    await tx
      .update(teamInvitations)
      .set({ revokedAt: new Date() })
      .where(
        and(
          eq(teamInvitations.teamId, input.teamId),
          eq(teamInvitations.email, email),
          isNull(teamInvitations.acceptedAt),
          isNull(teamInvitations.revokedAt),
        ),
      );
    const token = randomBytes(32).toString("base64url");
    const expiresAt = new Date(Date.now() + INVITE_TTL_DAYS * 86_400_000);
    const [row] = await tx
      .insert(teamInvitations)
      .values({
        teamId: input.teamId,
        email,
        role: input.role,
        tokenHash: hashToken(token),
        invitedBy: input.invitedBy,
        expiresAt,
      })
      .returning({ id: teamInvitations.id });
    return { id: row!.id, token, expiresAt };
  });
}

/** The team's pending invitations (not accepted, not cancelled, not expired). */
export async function pendingInvitations(teamId: string) {
  return db
    .select({
      id: teamInvitations.id,
      email: teamInvitations.email,
      role: teamInvitations.role,
      expiresAt: teamInvitations.expiresAt,
      createdAt: teamInvitations.createdAt,
      invitedBy: user.name,
    })
    .from(teamInvitations)
    .leftJoin(user, eq(user.id, teamInvitations.invitedBy))
    .where(
      and(
        eq(teamInvitations.teamId, teamId),
        isNull(teamInvitations.acceptedAt),
        isNull(teamInvitations.revokedAt),
        gt(teamInvitations.expiresAt, new Date()),
      ),
    )
    .orderBy(desc(teamInvitations.createdAt));
}

/** Cancels a pending invitation; false if none. */
export async function revokeInvitation(teamId: string, id: string): Promise<boolean> {
  const rows = await db
    .update(teamInvitations)
    .set({ revokedAt: new Date() })
    .where(
      and(
        eq(teamInvitations.id, id),
        eq(teamInvitations.teamId, teamId),
        isNull(teamInvitations.acceptedAt),
        isNull(teamInvitations.revokedAt),
      ),
    )
    .returning({ id: teamInvitations.id });
  return rows.length > 0;
}

/** Invitation page: team, role, inviter and status for this user. */
export async function previewInvitation(token: string, u: { email: string }) {
  const [row] = isTokenShape(token)
    ? await db
        .select({
          email: teamInvitations.email,
          role: teamInvitations.role,
          expiresAt: teamInvitations.expiresAt,
          acceptedAt: teamInvitations.acceptedAt,
          revokedAt: teamInvitations.revokedAt,
          teamName: teams.name,
          inviter: user.name,
        })
        .from(teamInvitations)
        .innerJoin(teams, eq(teams.id, teamInvitations.teamId))
        .leftJoin(user, eq(user.id, teamInvitations.invitedBy))
        .where(eq(teamInvitations.tokenHash, hashToken(token)))
    : [];
  const state = invitationState(row ?? null, u.email);
  if (!row || state === "invalid") return { state };
  return {
    state,
    teamName: row.teamName,
    role: row.role,
    inviter: row.inviter ?? null,
    email: row.email,
    expiresAt: row.expiresAt.toISOString(),
  };
}

/** Accepts the invitation: creates the membership and marks the link used. Returns the team id. */
export async function acceptInvitation(
  token: string,
  u: { id: string; email: string; emailVerified: boolean },
  requireVerified: boolean,
): Promise<{ teamId: string; alreadyMember: boolean }> {
  if (!isTokenShape(token)) throw new TeamError("invalid", 404);
  if (requireVerified && !u.emailVerified) throw new TeamError("email_not_verified", 403);
  return db.transaction(async (tx) => {
    const [inv] = await tx
      .select()
      .from(teamInvitations)
      .where(eq(teamInvitations.tokenHash, hashToken(token)))
      .for("update");
    const state = invitationState(inv ?? null, u.email);
    if (state !== "ok") throw new TeamError(state, state === "invalid" ? 404 : 409);

    const inserted = await tx
      .insert(teamMembers)
      .values({ teamId: inv!.teamId, userId: u.id, role: inv!.role })
      .onConflictDoNothing()
      .returning({ userId: teamMembers.userId });
    await tx
      .update(teamInvitations)
      .set({ acceptedAt: new Date(), acceptedBy: u.id })
      .where(eq(teamInvitations.id, inv!.id));
    return { teamId: inv!.teamId, alreadyMember: inserted.length === 0 };
  });
}
