/**
 * Team types and labels, also used by client components (no server-only code).
 * Functions that read the data are in lib/team.ts.
 */

export type TeamRole = "owner" | "moderator" | "member";

export interface TeamSummary {
  id: string;
  name: string;
  role: TeamRole;
  /** The user's personal account (not a team): its projects and keys belong to them alone */
  personal?: boolean;
  description: string | null;
  /** The logo's URL (/api/me/teams/:id/logo?v=…); null without a logo */
  logoUrl: string | null;
}

export interface TeamPermissions {
  /** Monthly limits, auto-approve, API keys, digest (owner) */
  manageSpending: boolean;
  /** Add or remove the team's Anthropic API key (owner) */
  modelKey: boolean;
  deleteTeam: boolean;
  renameTeam: boolean;
  changeRoles: boolean;
  linkInstallation: boolean;
  changeApprovalPolicy: boolean;
  /** Two-step verification required for members (owner only) */
  changeSecurityPolicy: boolean;
  invite: boolean;
  removeMembers: boolean;
  projectSettings: boolean;
  invitableRoles: ("moderator" | "member")[];
}

export interface TeamsView {
  active: TeamSummary;
  teams: TeamSummary[];
  permissions: TeamPermissions;
  /** The team requires 2FA and the user hasn't turned it on: the dashboard is locked except Settings */
  twoFactorBlocked?: boolean;
}

export interface TeamMember {
  userId: string;
  name: string;
  email: string;
  role: TeamRole;
  joinedAt: string;
  /** The linked GitHub account's username (how they're recognized when approving on a PR) */
  githubLogin: string | null;
  /** What the tests they approved this month cost and their monthly limit (null without permission) */
  spentThisMonthUsd: number | null;
  monthlyLimitUsd: number | null;
  /** Whether this person can change this member's limit */
  canSetLimit: boolean;
  /** Whether they meet the two-step verification requirement (only owners and moderators see it) */
  twoFactor: boolean | null;
  canRemove: boolean;
  canChangeRole: boolean;
}

export interface TeamInvitation {
  id: string;
  email: string;
  role: "moderator" | "member";
  expiresAt: string;
  createdAt: string;
  invitedBy: string | null;
}

/** Can non-members approve tests on PRs (api: teams/approval-gate.ts) */
export type ApprovalPolicy = "anyone" | "request" | "members";

/** Approval options on a personal account (no "request" since there are no members; the api counts it as "members") */
export const PERSONAL_POLICY_LABEL: Record<ApprovalPolicy, { label: string; note: string }> = {
  anyone: {
    label: "Anyone with write access",
    note: "Anyone with write access to the repository can approve tests on your Anthropic key. Pull requests from forks or bots still need you.",
  },
  request: {
    label: "Only you",
    note: "Only you can approve tests. When someone else tries, the test waits for you.",
  },
  members: {
    label: "Only you",
    note: "Only you can approve tests. When someone else tries, the test waits for you.",
  },
};

export const APPROVAL_POLICY_LABEL: Record<ApprovalPolicy, { label: string; note: string }> = {
  anyone: {
    label: "Anyone with write access",
    note: "Anyone with write access to the repository can approve tests. Pull requests from forks or bots still need a team member.",
  },
  request: {
    label: "Members; others ask to join",
    note: "Only team members can approve. When someone else tries, the test waits for a member and they can ask to join the team.",
  },
  members: {
    label: "Members only",
    note: "Only team members can approve tests. Others get a short note on the pull request.",
  },
};

export interface JoinRequest {
  id: string;
  name: string;
  email: string;
  githubLogin: string | null;
  repoFullName: string | null;
  prNumber: number | null;
  createdAt: string;
}

export interface MembersView {
  team: {
    id: string;
    name: string;
    personal?: boolean;
    description: string | null;
    logoUrl: string | null;
  };
  /** confirmWith: what an ownership transfer asks for (2FA code, password or nothing); owner only */
  me: { userId: string; role: TeamRole; confirmWith?: "code" | "email" | "password" | null };
  permissions: TeamPermissions;
  members: TeamMember[];
  invitations: TeamInvitation[];
  approvalPolicy: ApprovalPolicy;
  requireTwoFactor: boolean;
  /** Last month's summary to the owner on the first of the month */
  monthlyDigest: boolean;
  joinRequests: JoinRequest[];
}

export const ROLE_LABEL: Record<TeamRole, string> = {
  owner: "Owner",
  moderator: "Moderator",
  member: "Member",
};
