/**
 * Team audit log: membership, roles, settings, project access, approvals and spending settings.
 * Owners and moderators see it on the Team page (GET /me/team/audit).
 *
 * Writing an entry never breaks an action: errors are logged and the request continues. Called
 * inside a transaction it's written or rolled back with that transaction.
 */
import { db } from "../db/client";
import { teamAuditLog } from "../db/schema";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export const AUDIT_ACTIONS = [
  "team.created",
  "team.updated",
  "team.logo_changed",
  "member.invited",
  "invitation.revoked",
  "invitation.accepted",
  "member.role_changed",
  "member.removed",
  "member.left",
  "member.limit_changed",
  "owner.transferred",
  "join_request.accepted",
  "join_request.declined",
  "approval_policy.changed",
  "two_factor.changed",
  "monthly_digest.changed",
  "team_limit.changed",
  "issue.created",
  "api_key.created",
  "api_key.revoked",
  "model_key.set",
  "model_key.removed",
  "retention.changed",
  "team.exported",
  "installation.linked",
  "project.setting_changed",
  "run.approved",
] as const;
export type AuditAction = (typeof AUDIT_ACTIONS)[number];

export interface AuditActor {
  id?: string | null;
  name?: string | null;
  email?: string | null;
  /** Name to show without an account (e.g. "@octocat", "Detectline"). */
  label?: string;
}

export const actorLabel = (a: AuditActor): string =>
  a.label ?? (a.name?.trim() || a.email || "Someone");

export async function audit(
  entry: {
    teamId: string;
    actor: AuditActor;
    action: AuditAction;
    target?: string | null;
    details?: Record<string, unknown>;
  },
  tx: Tx | typeof db = db,
): Promise<void> {
  try {
    await tx.insert(teamAuditLog).values({
      teamId: entry.teamId,
      actorUserId: entry.actor.id ?? null,
      actorLabel: actorLabel(entry.actor).slice(0, 200),
      action: entry.action,
      target: entry.target?.slice(0, 300) ?? null,
      details: entry.details ?? null,
    });
  } catch (err) {
    // Inside a transaction the error breaks the transaction: not swallowed, rethrown
    if (tx !== db) throw err;
    console.error("[audit] couldn't write entry", entry.action, err);
  }
}

/** A user's display name (for the entry's target); null if not found. */
export async function userLabel(userId: string): Promise<string | null> {
  const { user } = await import("../db/auth-schema");
  const { eq } = await import("drizzle-orm");
  const [u] = await db
    .select({ name: user.name, email: user.email })
    .from(user)
    .where(eq(user.id, userId));
  return u ? u.name?.trim() || u.email : null;
}
