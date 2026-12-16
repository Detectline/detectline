/**
 * Is the person deciding on a test on a PR (tick, check button, @detectline comment, "False alarm"
 * box) allowed to? Every trigger goes through this one rule.
 *
 *   1. Write access to the repository on GitHub (write, maintain, admin) is required.
 *   2. Is the person's GitHub account (by numeric id) linked to a Detectline member of the
 *      installation's team? Members pass.
 *   3. For non-members the team's setting decides:
 *        anyone   write access is enough (the original behavior; default for migrated accounts)
 *        request  the test doesn't start; a member must approve, and a join request opens for the
 *                 person (default for new teams)
 *        members  members only; no requests open
 *   4. For PRs from a fork or a bot a member's approval is required whatever the setting;
 *      bots never count as members.
 *
 * A pure function: doesn't touch the database or GitHub (teams/approval-gate.test.ts).
 */
export const APPROVAL_POLICIES = ["anyone", "request", "members"] as const;
export type ApprovalPolicy = (typeof APPROVAL_POLICIES)[number];

export const isApprovalPolicy = (v: unknown): v is ApprovalPolicy =>
  typeof v === "string" && (APPROVAL_POLICIES as readonly string[]).includes(v);

/** Teams whose setting can't be read (old ones) keep the original behavior. */
export const policyOf = (v: unknown): ApprovalPolicy => (isApprovalPolicy(v) ? v : "anyone");

export interface GateInput {
  /** Whether they have write access to the repository on GitHub. */
  hasWrite: boolean;
  /** Whether the decider is a bot (GitHub sender.type === "Bot"). */
  actorIsBot: boolean;
  /** Whether the person's GitHub account is linked to a member of the team. */
  isMember: boolean;
  policy: ApprovalPolicy;
  /** The PR comes from a fork or a bot (like Dependabot). */
  untrustedPr: boolean;
}

export type GateResult =
  | { ok: true; asMember: boolean }
  | {
      ok: false;
      /** no_write: no write access; member_required: a member's approval is required; members_only */
      reason: "no_write" | "member_required" | "members_only";
      /** Whether to open a join request for the person (the "request" setting). */
      joinRequest: boolean;
    };

export function approvalGate(i: GateInput): GateResult {
  if (!i.hasWrite) return { ok: false, reason: "no_write", joinRequest: false };
  const member = i.isMember && !i.actorIsBot;
  if (member) return { ok: true, asMember: true };
  if (i.policy === "members") return { ok: false, reason: "members_only", joinRequest: false };
  if (i.policy === "anyone" && !i.untrustedPr && !i.actorIsBot) {
    return { ok: true, asMember: false };
  }
  return {
    ok: false,
    reason: "member_required",
    joinRequest: i.policy === "request" && !i.actorIsBot,
  };
}

/** Is the PR from a fork or a bot? (no head repository means the fork was deleted: untrusted) */
export function isUntrustedPr(
  pr: {
    head?: { repo?: { full_name?: string } | null } | null;
    user?: { type?: string; login?: string } | null;
  },
  repoFullName: string,
): boolean {
  const headRepo = pr.head?.repo?.full_name;
  const fromFork = !headRepo || headRepo.toLowerCase() !== repoFullName.toLowerCase();
  const fromBot = pr.user?.type === "Bot" || Boolean(pr.user?.login?.endsWith("[bot]"));
  return fromFork || fromBot;
}

/** Who can approve, for the approval comment on the PR (in the report language). */
export function approverRuleText(policy: ApprovalPolicy, l: "en" | "tr" = "en"): string {
  if (l === "tr")
    return policy === "anyone"
      ? "Yalnızca bu repoda yazma yetkisi olanlar onaylayabilir. Fork ya da bot pull request'lerini Detectline takımından biri onaylamalı."
      : "Yalnızca bu reponun Detectline takımında olup yazma yetkisi olanlar onaylayabilir.";
  return policy === "anyone"
    ? "Only people with write access to this repository can approve. Pull requests from forks or bots need a member of the Detectline team."
    : "Only members of the Detectline team for this repository who have write access can approve.";
}
