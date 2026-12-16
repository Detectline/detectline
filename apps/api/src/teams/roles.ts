/**
 * Team roles and permissions. Every endpoint asks for permissions here (teams/context.ts).
 *
 *   owner      spending limits, deleting the team, changing roles, linking the GitHub installation,
 *              whether non-members can approve tests (people who can spend the team's Anthropic credit)
 *   moderator  inviting and removing members (except owners and moderators), project settings
 *   member     seeing usage and tests, running tests, marking "not a bug"
 *
 * A team has a single owner; the owner role isn't given by invitation or role change, only the owner
 * can transfer it (POST /me/team/transfer).
 */
export const TEAM_ROLES = ["owner", "moderator", "member"] as const;
export type TeamRole = (typeof TEAM_ROLES)[number];

/** Davetle verilebilen roller. */
export const INVITE_ROLES = ["moderator", "member"] as const;
export type InviteRole = (typeof INVITE_ROLES)[number];

export const isTeamRole = (value: unknown): value is TeamRole =>
  typeof value === "string" && (TEAM_ROLES as readonly string[]).includes(value);

export type TeamAction =
  | "spending.manage" // monthly limits, auto-approve, API keys, digest
  | "model.key" // the team's Anthropic API key
  | "team.delete"
  | "team.rename"
  | "roles.change"
  | "installation.link" // linking the GitHub installation to the team
  | "approvals.policy" // whether non-members can approve tests (teams/approval-gate.ts)
  | "security.policy" // two-step verification requirement for members
  | "members.invite"
  | "members.remove"
  | "project.settings" // Slack, instructions, device, model, test accounts, notes
  | "runs.view"
  | "runs.start"
  | "bugs.mark"; // marking "not a bug"

const OWNER_ONLY: ReadonlySet<TeamAction> = new Set([
  "spending.manage",
  "model.key",
  "team.delete",
  "team.rename",
  "roles.change",
  "installation.link",
  "approvals.policy",
  "security.policy",
]);
const MODERATOR_UP: ReadonlySet<TeamAction> = new Set([
  "members.invite", // also accepting / declining join requests
  "members.remove",
  "project.settings",
]);

/**
 * Team-only actions that can't be done on a personal account: members and invitations, roles,
 * deleting or renaming the team (the personal account's name is the user's name), 2FA requirement for members.
 */
const TEAM_ONLY: ReadonlySet<TeamAction> = new Set([
  "team.delete",
  "team.rename",
  "roles.change",
  "security.policy",
  "members.invite",
  "members.remove",
]);

/** Can this action be done on a personal account? */
export const allowedInPersonal = (action: TeamAction) => !TEAM_ONLY.has(action);

/** Can the role do this action? */
export function can(role: TeamRole, action: TeamAction): boolean {
  if (role === "owner") return true;
  if (OWNER_ONLY.has(action)) return false;
  if (MODERATOR_UP.has(action)) return role === "moderator";
  return true;
}

/** Which roles can this role invite with? (giving roles is the owner's job: moderators invite members only) */
export function invitableRoles(role: TeamRole): InviteRole[] {
  if (role === "owner") return ["moderator", "member"];
  if (role === "moderator") return ["member"];
  return [];
}

/** Can actor remove a member with the target role? (removing yourself is separate: leave) */
export function canRemove(actor: TeamRole, target: TeamRole): boolean {
  if (target === "owner") return false;
  if (actor === "owner") return true;
  return actor === "moderator" && target === "member";
}

/** Can actor change a member's role to `to`? The owner role isn't given and the owner's doesn't change. */
export function canChangeRole(actor: TeamRole, target: TeamRole, to: TeamRole): boolean {
  return actor === "owner" && target !== "owner" && to !== "owner";
}

/** Can a member leave the team on their own? The owner can't (they can delete the team). */
export const canLeave = (role: TeamRole) => role !== "owner";

/**
 * Can actor set the monthly spending limit of a member with the target role? The owner sets it for
 * moderators and members, a moderator only for members. The owner has no limit.
 */
export function canSetLimit(actor: TeamRole, target: TeamRole): boolean {
  if (target === "owner") return false;
  if (actor === "owner") return true;
  return actor === "moderator" && target === "member";
}
