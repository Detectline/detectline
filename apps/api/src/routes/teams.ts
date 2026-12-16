/**
 * Team endpoints (session required; changes only from our own site, see fromOwnSite).
 *
 *   GET    /me/teams                       the user's teams, the selected team and permissions
 *   POST   /me/teams                       new team { name, description? } (creator becomes owner, it gets selected)
 *   POST   /me/teams/:id/activate          select a team (dl_team cookie)
 *   GET    /me/teams/:id/logo              the team's logo (members only)
 *   PATCH  /me/team                        selected team's name and description { name?, description? } owner
 *   PUT    /me/team/logo                   logo { dataUrl } (PNG, JPEG, WebP)      owner
 *   DELETE /me/team/logo                   remove the logo                         owner
 *   DELETE /me/team                        delete the selected team                owner
 *   GET    /me/team/members                members (and pending invitations for those who can invite)
 *   POST   /me/team/invitations            invite { email, role }                  owner, moderator
 *   DELETE /me/team/invitations/:id        cancel an invitation                    owner, moderator
 *   PATCH  /me/team/members/:userId        role { role }                           owner
 *   POST   /me/team/transfer               transfer ownership to a member { userId, code | password }   owner
 *   PATCH  /me/team/members/:userId/limit  monthly spending limit { monthlyLimitUsd | null }
 *                                          owner (for moderators and members), moderator (for members)
 *   DELETE /me/team/members/:userId        remove a member (yourself: leave the team)
 *   PATCH  /me/team/approval-policy        whether non-members can approve tests { policy } owner
 *   POST   /me/team/join-requests/:id/accept   accept a join request (becomes member) owner, moderator
 *   POST   /me/team/join-requests/:id/decline  decline a join request          owner, moderator
 *   GET    /me/github                      the user's linked GitHub account (Settings)
 *   GET    /invitations/:token             invitation page
 *   POST   /invitations/:token/accept      accept the invitation (the team gets selected)
 *
 * Rules are in teams/roles.ts, invitations in teams/invitations.ts.
 */
import { clientIp } from "../client-ip";
import { requireStepUp, sendStepUpEmailCode, stepUpFor, verifyStepUp } from "../teams/step-up";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { and, asc, desc, eq, inArray, lt, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client";
import { user } from "../db/auth-schema";
import {
  githubInstallations,
  githubLogins,
  teamAuditLog,
  teamJoinRequests,
  teamMembers,
  teams,
} from "../db/schema";
import { account } from "../db/auth-schema";
import { APPROVAL_POLICIES, policyOf } from "../teams/approval-gate";
import { githubOfUser } from "../teams/github-identity";
import { logoUrl, parseLogo } from "../teams/logo";
import { teamSpendThisMonth } from "../teams/spend-limits";
import { audit, userLabel } from "../teams/audit";
import { env } from "../env";
import { sendTeamInvitationEmail } from "../mailer";
import { requireUser } from "../require-user";
import {
  fromOwnSite,
  meetsTwoFactor,
  requireTeam,
  requireTeamPermission,
  roleIn,
  setTeamCookie,
  teamsOf,
} from "../teams/context";
import {
  acceptInvitation,
  createInvitation,
  pendingInvitations,
  previewInvitation,
  revokeInvitation,
  TeamError,
} from "../teams/invitations";
import {
  allowedInPersonal,
  can,
  canChangeRole,
  canLeave,
  canRemove,
  canSetLimit,
  INVITE_ROLES,
  invitableRoles,
  isTeamRole,
  TEAM_ROLES,
  type TeamAction,
  type TeamRole,
} from "../teams/roles";

const TeamName = z.string().trim().min(1).max(80);
// An empty description is removed (null)
const TeamDescription = z
  .string()
  .trim()
  .max(280)
  .transform((d) => d || null);
const NewTeam = z.object({ name: TeamName, description: TeamDescription.optional() });
const TeamUpdate = z
  .object({ name: TeamName.optional(), description: TeamDescription.nullable().optional() })
  .refine((u) => u.name !== undefined || u.description !== undefined);
const LogoBody = z.object({ dataUrl: z.string().max(400_000) });
const IdParams = z.object({ id: z.string().uuid() });

export type TeamProfile = { description: string | null; logoUrl: string | null };

/** Teams' descriptions and logo URLs (the logo itself isn't read). */
export async function profilesOf(ids: string[]): Promise<Map<string, TeamProfile>> {
  if (!ids.length) return new Map();
  const rows = await db
    .select({ id: teams.id, description: teams.description, logoUpdatedAt: teams.logoUpdatedAt })
    .from(teams)
    .where(inArray(teams.id, ids));
  return new Map(
    rows.map((r) => [
      r.id,
      { description: r.description, logoUrl: logoUrl(r.id, r.logoUpdatedAt) },
    ]),
  );
}

const UserParams = z.object({ userId: z.string().min(1).max(100) });
const TokenParams = z.object({ token: z.string().min(1).max(200) });
const InviteBody = z.object({
  email: z.string().trim().email().max(200),
  role: z.enum(INVITE_ROLES),
});
const RoleBody = z.object({ role: z.enum(TEAM_ROLES) });
const TransferBody = z.object({
  userId: z.string().min(1).max(100),
  // Re-authentication (teams/step-up.ts): 2FA code or password
  code: z.string().max(20).optional(),
  password: z.string().max(200).optional(),
});
const PolicyBody = z.object({ policy: z.enum(APPROVAL_POLICIES) });
const SecurityBody = z.object({ requireTwoFactor: z.boolean() });
const DigestBody = z.object({ monthlyDigest: z.boolean() });
const AuditQuery = z.object({
  before: z.string().datetime().optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});
const LimitBody = z.object({
  monthlyLimitUsd: z.number().positive().max(100_000).nullable(),
});

/** Permissions of the selected role, so the UI can show buttons (the real checks are in the endpoints). */
/** Permissions for the UI; team-only actions are off on a personal account (roles.ts allowedInPersonal). */
function permissionsOf(role: TeamRole, personal: boolean) {
  const ok = (action: TeamAction) => can(role, action) && (!personal || allowedInPersonal(action));
  return {
    manageSpending: ok("spending.manage"),
    deleteTeam: ok("team.delete"),
    renameTeam: ok("team.rename"),
    changeRoles: ok("roles.change"),
    linkInstallation: ok("installation.link"),
    changeApprovalPolicy: ok("approvals.policy"),
    changeSecurityPolicy: ok("security.policy"),
    invite: ok("members.invite"),
    removeMembers: ok("members.remove"),
    projectSettings: ok("project.settings"),
    startRuns: ok("runs.start"),
    modelKey: ok("model.key"),
    invitableRoles: personal ? [] : invitableRoles(role),
  };
}

/** Sends 403 and returns false if a changing request came from another site (CSRF). */
function ownSite(req: FastifyRequest, reply: FastifyReply): boolean {
  if (fromOwnSite(req)) return true;
  void reply.code(403).send({ error: "forbidden" });
  return false;
}

function sendTeamError(reply: FastifyReply, err: unknown) {
  if (err instanceof TeamError) return reply.code(err.status).send({ error: err.code });
  throw err;
}

async function memberOf(teamId: string, userId: string) {
  const [m] = await db
    .select({ role: teamMembers.role })
    .from(teamMembers)
    .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, userId)));
  return m && isTeamRole(m.role) ? { role: m.role } : null;
}

export async function teamRoutes(app: FastifyInstance) {
  // In a team that requires 2FA, a user without it still sees their teams (so they can switch)
  app.get(
    "/me/teams",
    { preHandler: requireTeam, config: { allowWithoutTwoFactor: true } },
    async (req) => {
      // The personal account comes first
      const list = (await teamsOf(req.user!.id)).sort(
        (a, b) => Number(b.personal) - Number(a.personal),
      );
      const profiles = await profilesOf(list.map((t) => t.id));
      const withProfile = <T extends { id: string }>(t: T) => ({
        ...t,
        description: profiles.get(t.id)?.description ?? null,
        logoUrl: profiles.get(t.id)?.logoUrl ?? null,
      });
      return {
        active: withProfile(req.team!),
        teams: list.map(withProfile),
        permissions: permissionsOf(req.team!.role, req.team!.personal),
        // The team requires 2FA and this user hasn't turned it on: the dashboard is locked except Settings
        twoFactorBlocked: req.twoFactorBlocked === true,
      };
    },
  );

  app.post(
    "/me/teams",
    {
      preHandler: requireUser,
      config: { rateLimit: { max: 10, timeWindow: "1 hour" } },
    },
    async (req, reply) => {
      if (!ownSite(req, reply)) return;
      const { name, description } = NewTeam.parse(req.body);
      const team = await db.transaction(async (tx) => {
        const [t] = await tx
          .insert(teams)
          .values({
            name,
            description: description ?? null,
            createdBy: req.user!.id,
            approvalPolicy: "request",
          })
          .returning({ id: teams.id, name: teams.name });
        await tx.insert(teamMembers).values({ teamId: t!.id, userId: req.user!.id, role: "owner" });
        await audit({ teamId: t!.id, actor: req.user!, action: "team.created", target: name }, tx);
        return t!;
      });
      setTeamCookie(reply, team.id);
      return reply.code(201).send({ ...team, role: "owner" });
    },
  );

  app.post("/me/teams/:id/activate", { preHandler: requireUser }, async (req, reply) => {
    if (!ownSite(req, reply)) return;
    const p = IdParams.safeParse(req.params);
    if (!p.success || !(await roleIn(p.data.id, req.user!.id))) {
      return reply.code(404).send({ error: "not_found" });
    }
    setTeamCookie(reply, p.data.id);
    return { ok: true };
  });

  app.patch(
    "/me/team",
    { preHandler: requireTeamPermission("team.rename") },
    async (req, reply) => {
      if (!ownSite(req, reply)) return;
      const update = TeamUpdate.parse(req.body);
      await db
        .update(teams)
        .set({ ...update, updatedAt: new Date() })
        .where(eq(teams.id, req.team!.id));
      await audit({
        teamId: req.team!.id,
        actor: req.user!,
        action: "team.updated",
        details: {
          fields: Object.keys(update),
          ...("name" in update ? { name: update.name } : {}),
        },
      });
      return { ok: true, ...update };
    },
  );

  app.put(
    "/me/team/logo",
    {
      preHandler: requireTeamPermission("team.rename"),
      config: { rateLimit: { max: 30, timeWindow: "1 hour" } },
    },
    async (req, reply) => {
      if (!ownSite(req, reply)) return;
      const parsed = parseLogo(LogoBody.parse(req.body).dataUrl);
      if ("error" in parsed) return reply.code(400).send({ error: parsed.error });
      const now = new Date();
      await db
        .update(teams)
        .set({ logo: parsed.base64, logoType: parsed.type, logoUpdatedAt: now, updatedAt: now })
        .where(eq(teams.id, req.team!.id));
      await audit({ teamId: req.team!.id, actor: req.user!, action: "team.logo_changed" });
      return { ok: true, logoUrl: logoUrl(req.team!.id, now) };
    },
  );

  app.delete(
    "/me/team/logo",
    { preHandler: requireTeamPermission("team.rename") },
    async (req, reply) => {
      if (!ownSite(req, reply)) return;
      await db
        .update(teams)
        .set({ logo: null, logoType: null, logoUpdatedAt: null, updatedAt: new Date() })
        .where(eq(teams.id, req.team!.id));
      await audit({
        teamId: req.team!.id,
        actor: req.user!,
        action: "team.logo_changed",
        details: { removed: true },
      });
      return { ok: true };
    },
  );

  // The logo only for team members; the URL is versioned, so it can be cached for a long time
  app.get("/me/teams/:id/logo", { preHandler: requireUser }, async (req, reply) => {
    const p = IdParams.safeParse(req.params);
    if (!p.success || !(await roleIn(p.data.id, req.user!.id))) {
      return reply.code(404).send({ error: "not_found" });
    }
    const [row] = await db
      .select({ logo: teams.logo, type: teams.logoType })
      .from(teams)
      .where(eq(teams.id, p.data.id));
    if (!row?.logo || !row.type) return reply.code(404).send({ error: "not_found" });
    return reply
      .header("content-type", row.type)
      .header("cache-control", "private, max-age=31536000, immutable")
      .header("x-content-type-options", "nosniff")
      .header("content-security-policy", "default-src 'none'")
      .send(Buffer.from(row.logo, "base64"));
  });

  // A team can't be deleted while an installation is linked (so projects aren't lost)
  app.delete(
    "/me/team",
    {
      preHandler: requireTeamPermission("team.delete"),
      config: { rateLimit: { max: 10, timeWindow: "15 minutes" } },
    },
    async (req, reply) => {
      if (!ownSite(req, reply)) return;
      const teamId = req.team!.id;
      const [inst] = await db
        .select({ n: sql<number>`count(*)::int` })
        .from(githubInstallations)
        .where(eq(githubInstallations.teamId, teamId));
      if ((inst?.n ?? 0) > 0) return reply.code(409).send({ error: "has_installations" });
      if (!(await requireStepUp(req, reply))) return;
      await db.delete(teams).where(eq(teams.id, teamId));
      setTeamCookie(reply, null);
      return { ok: true };
    },
  );

  app.get("/me/team/members", { preHandler: requireTeam }, async (req) => {
    const team = req.team!;
    const members = await db
      .select({
        userId: teamMembers.userId,
        role: teamMembers.role,
        joinedAt: teamMembers.createdAt,
        name: user.name,
        email: user.email,
        githubLogin: githubLogins.login,
        monthlyLimitUsd: teamMembers.monthlyLimitUsd,
        twoFactorEnabled: user.twoFactorEnabled,
        // Whether they have a password: without one (GitHub-only sign-in) GitHub satisfies the 2FA requirement
        hasPassword: sql<boolean>`exists (select 1 from ${account} a where a.user_id = ${teamMembers.userId} and a.provider_id = 'credential')`,
      })
      .from(teamMembers)
      .innerJoin(user, eq(user.id, teamMembers.userId))
      .leftJoin(
        account,
        and(eq(account.userId, teamMembers.userId), eq(account.providerId, "github")),
      )
      .leftJoin(githubLogins, sql`${githubLogins.githubId}::text = ${account.accountId}`)
      .where(eq(teamMembers.teamId, team.id))
      .orderBy(asc(teamMembers.createdAt));
    const [settings] = await db
      .select({
        policy: teams.approvalPolicy,
        requireTwoFactor: teams.requireTwoFactor,
        monthlyDigest: teams.monthlyDigest,
        description: teams.description,
        logoUpdatedAt: teams.logoUpdatedAt,
      })
      .from(teams)
      .where(eq(teams.id, team.id));
    const order: Record<string, number> = { owner: 0, moderator: 1, member: 2 };
    // This month's spending and limit: owners and moderators see everyone's, members only their own
    const spend = await teamSpendThisMonth(team.id);
    const seesAll = can(team.role, "members.invite");
    return {
      team: {
        id: team.id,
        name: team.name,
        personal: team.personal,
        description: settings?.description ?? null,
        logoUrl: logoUrl(team.id, settings?.logoUpdatedAt ?? null),
      },
      me: {
        userId: req.user!.id,
        role: team.role,
        // What an ownership transfer will ask for (teams/step-up.ts)
        ...(team.role === "owner" ? { confirmWith: await stepUpFor(req.user!.id) } : {}),
      },
      permissions: permissionsOf(team.role, team.personal),
      members: members
        .filter((m) => isTeamRole(m.role))
        .sort((a, b) => (order[a.role] ?? 9) - (order[b.role] ?? 9))
        .map(({ twoFactorEnabled, hasPassword, ...m }) => ({
          ...m,
          // Whether they meet the two-step verification requirement (only owners and moderators see this)
          twoFactor: seesAll ? twoFactorEnabled === true || !hasPassword : null,
          ...(seesAll || m.userId === req.user!.id
            ? { spentThisMonthUsd: spend.get(m.userId) ?? 0, monthlyLimitUsd: m.monthlyLimitUsd }
            : { spentThisMonthUsd: null, monthlyLimitUsd: null }),
          canSetLimit: canSetLimit(team.role, m.role as TeamRole),
          joinedAt: m.joinedAt.toISOString(),
          // Whether this person can remove this member / change their role (for the UI)
          canRemove:
            m.userId === req.user!.id
              ? canLeave(team.role)
              : canRemove(team.role, m.role as TeamRole),
          canChangeRole:
            m.userId !== req.user!.id && canChangeRole(team.role, m.role as TeamRole, "member"),
        })),
      approvalPolicy: policyOf(settings?.policy),
      requireTwoFactor: settings?.requireTwoFactor ?? false,
      monthlyDigest: settings?.monthlyDigest ?? true,
      joinRequests: can(team.role, "members.invite")
        ? (
            await db
              .select({
                id: teamJoinRequests.id,
                githubLogin: teamJoinRequests.githubLogin,
                repoFullName: teamJoinRequests.repoFullName,
                prNumber: teamJoinRequests.prNumber,
                createdAt: teamJoinRequests.createdAt,
                name: user.name,
                email: user.email,
              })
              .from(teamJoinRequests)
              .innerJoin(user, eq(user.id, teamJoinRequests.userId))
              .where(
                and(eq(teamJoinRequests.teamId, team.id), eq(teamJoinRequests.status, "pending")),
              )
              .orderBy(asc(teamJoinRequests.createdAt))
          ).map((r) => ({ ...r, createdAt: r.createdAt.toISOString() }))
        : [],
      invitations: can(team.role, "members.invite")
        ? (await pendingInvitations(team.id)).map((i) => ({
            ...i,
            expiresAt: i.expiresAt.toISOString(),
            createdAt: i.createdAt.toISOString(),
          }))
        : [],
    };
  });

  app.post(
    "/me/team/invitations",
    {
      preHandler: requireTeamPermission("members.invite"),
      config: {
        rateLimit: {
          max: 30,
          timeWindow: "1 hour",
          hook: "preHandler",
          keyGenerator: (req) => `team-invite:${req.user?.id ?? clientIp(req)}`,
        },
      },
    },
    async (req, reply) => {
      if (!ownSite(req, reply)) return;
      const team = req.team!;
      const body = InviteBody.parse(req.body);
      if (!invitableRoles(team.role).includes(body.role)) {
        return reply.code(403).send({ error: "forbidden_role" });
      }
      try {
        const inv = await createInvitation({
          teamId: team.id,
          email: body.email,
          role: body.role,
          invitedBy: req.user!.id,
        });
        const url = `${env.webOrigin}/invite/${inv.token}`;
        await audit({
          teamId: team.id,
          actor: req.user!,
          action: "member.invited",
          target: body.email.trim().toLowerCase(),
          details: { role: body.role },
        });
        // The invitation is valid even if the email fails: the link is returned to the inviter too (to copy and share)
        await sendTeamInvitationEmail({
          to: body.email.trim().toLowerCase(),
          teamName: team.name,
          inviterName: req.user!.name || req.user!.email,
          role: body.role,
          url,
          expiresAt: inv.expiresAt,
        }).catch((err: unknown) => req.log.error({ err }, "Couldn't send the invitation email"));
        return reply.code(201).send({ id: inv.id, url, expiresAt: inv.expiresAt.toISOString() });
      } catch (err) {
        return sendTeamError(reply, err);
      }
    },
  );

  app.delete(
    "/me/team/invitations/:id",
    { preHandler: requireTeamPermission("members.invite") },
    async (req, reply) => {
      if (!ownSite(req, reply)) return;
      const p = IdParams.safeParse(req.params);
      if (!p.success || !(await revokeInvitation(req.team!.id, p.data.id))) {
        return reply.code(404).send({ error: "not_found" });
      }
      await audit({ teamId: req.team!.id, actor: req.user!, action: "invitation.revoked" });
      return { ok: true };
    },
  );

  app.patch(
    "/me/team/members/:userId",
    {
      preHandler: requireTeamPermission("roles.change"),
      config: { rateLimit: { max: 20, timeWindow: "15 minutes" } },
    },
    async (req, reply) => {
      if (!ownSite(req, reply)) return;
      const team = req.team!;
      const p = UserParams.safeParse(req.params);
      if (!p.success) return reply.code(404).send({ error: "not_found" });
      const { role } = RoleBody.parse(req.body);
      const target = await memberOf(team.id, p.data.userId);
      if (!target) return reply.code(404).send({ error: "not_found" });
      if (p.data.userId === req.user!.id || !canChangeRole(team.role, target.role, role)) {
        return reply.code(403).send({ error: "forbidden_role" });
      }
      if (target.role !== role && !(await requireStepUp(req, reply))) return;
      await db
        .update(teamMembers)
        .set({ role })
        .where(and(eq(teamMembers.teamId, team.id), eq(teamMembers.userId, p.data.userId)));
      await audit({
        teamId: team.id,
        actor: req.user!,
        action: "member.role_changed",
        target: await userLabel(p.data.userId),
        details: { from: target.role, to: role },
      });
      return { ok: true, role };
    },
  );

  // Ownership transfer: the target member becomes owner, the old owner stays as moderator (a team has one owner).
  // An owner who wants to delete their account must do this first (teams/account-deletion.ts).
  // For accounts with email 2FA, a confirmation code for sensitive actions (e.g. ownership transfer)
  // What sensitive actions ask for: "code" (app), "email" (emailed code), "password", null
  app.get("/me/step-up", { preHandler: requireUser }, async (req) => ({
    method: await stepUpFor(req.user!.id),
  }));

  app.post(
    "/me/step-up/code",
    {
      preHandler: requireUser,
      config: { rateLimit: { max: 5, timeWindow: "15 minutes" } },
    },
    async (req, reply) => {
      if (!ownSite(req, reply)) return;
      const r = await sendStepUpEmailCode(req.user!.id);
      if (r === "not_email") return reply.code(400).send({ error: "not_email_method" });
      if (r === "wait") return reply.code(429).send({ error: "wait" });
      return { sent: true };
    },
  );

  // Even with a stolen session the team can't be transferred: the owner re-enters their 2FA code (or password).
  // If the team requires 2FA it can't go to someone without 2FA (they couldn't enter the team)
  app.post(
    "/me/team/transfer",
    {
      preHandler: requireTeamPermission("roles.change"),
      config: { rateLimit: { max: 10, timeWindow: "15 minutes" } },
    },
    async (req, reply) => {
      if (!ownSite(req, reply)) return;
      const team = req.team!;
      if (team.role !== "owner") return reply.code(403).send({ error: "forbidden_role" });
      const { userId, code, password } = TransferBody.parse(req.body);
      if (userId === req.user!.id) return reply.code(400).send({ error: "already_owner" });
      const [targetUser] = await db
        .select({ id: user.id, twoFactorEnabled: user.twoFactorEnabled })
        .from(teamMembers)
        .innerJoin(user, eq(user.id, teamMembers.userId))
        .where(and(eq(teamMembers.teamId, team.id), eq(teamMembers.userId, userId)));
      if (!targetUser) return reply.code(404).send({ error: "not_found" });
      if (team.requireTwoFactor && !(await meetsTwoFactor(targetUser))) {
        return reply.code(409).send({ error: "target_needs_two_factor" });
      }
      const check = await verifyStepUp(req, { code, password });
      if (!check.ok) return reply.code(400).send({ error: check.error });
      const done = await db.transaction(async (tx) => {
        const [target] = await tx
          .select({ role: teamMembers.role })
          .from(teamMembers)
          .where(and(eq(teamMembers.teamId, team.id), eq(teamMembers.userId, userId)))
          .for("update");
        if (!target) return false;
        await tx
          .update(teamMembers)
          .set({ role: "moderator" })
          .where(and(eq(teamMembers.teamId, team.id), eq(teamMembers.userId, req.user!.id)));
        // The owner has no monthly spending limit
        await tx
          .update(teamMembers)
          .set({ role: "owner", monthlyLimitUsd: null })
          .where(and(eq(teamMembers.teamId, team.id), eq(teamMembers.userId, userId)));
        await audit(
          {
            teamId: team.id,
            actor: req.user!,
            action: "owner.transferred",
            target: await userLabel(userId),
          },
          tx,
        );
        return true;
      });
      if (!done) return reply.code(404).send({ error: "not_found" });
      return { ok: true };
    },
  );

  app.patch("/me/team/members/:userId/limit", { preHandler: requireTeam }, async (req, reply) => {
    if (!ownSite(req, reply)) return;
    const team = req.team!;
    const p = UserParams.safeParse(req.params);
    if (!p.success) return reply.code(404).send({ error: "not_found" });
    const { monthlyLimitUsd } = LimitBody.parse(req.body);
    const target = await memberOf(team.id, p.data.userId);
    if (!target) return reply.code(404).send({ error: "not_found" });
    if (!canSetLimit(team.role, target.role)) {
      return reply.code(403).send({ error: "forbidden_role" });
    }
    await db
      .update(teamMembers)
      .set({ monthlyLimitUsd })
      .where(and(eq(teamMembers.teamId, team.id), eq(teamMembers.userId, p.data.userId)));
    await audit({
      teamId: team.id,
      actor: req.user!,
      action: "member.limit_changed",
      target: await userLabel(p.data.userId),
      details: { monthlyLimitUsd },
    });
    return { ok: true, monthlyLimitUsd };
  });

  // A member without 2FA can still leave the team (only removing themselves)
  app.delete(
    "/me/team/members/:userId",
    {
      preHandler: requireTeam,
      config: { allowWithoutTwoFactor: true, rateLimit: { max: 20, timeWindow: "15 minutes" } },
    },
    async (req, reply) => {
      if (!ownSite(req, reply)) return;
      const team = req.team!;
      const p = UserParams.safeParse(req.params);
      if (req.twoFactorBlocked && p.success && p.data.userId !== req.user!.id) {
        return reply.code(403).send({ error: "two_factor_required", team: team.name });
      }
      if (!p.success) return reply.code(404).send({ error: "not_found" });
      const self = p.data.userId === req.user!.id;
      const target = await memberOf(team.id, p.data.userId);
      if (!target) return reply.code(404).send({ error: "not_found" });
      const allowed = self ? canLeave(team.role) : canRemove(team.role, target.role);
      if (!allowed) return reply.code(403).send({ error: "forbidden_role" });
      // Removing someone else requires re-authentication; leaving doesn't
      if (!self && !(await requireStepUp(req, reply))) return;
      const removedLabel = self ? null : await userLabel(p.data.userId);
      await db
        .delete(teamMembers)
        .where(and(eq(teamMembers.teamId, team.id), eq(teamMembers.userId, p.data.userId)));
      await audit({
        teamId: team.id,
        actor: req.user!,
        action: self ? "member.left" : "member.removed",
        target: removedLabel,
        details: { role: target.role },
      });
      if (self) setTeamCookie(reply, null);
      return { ok: true };
    },
  );

  app.patch(
    "/me/team/approval-policy",
    { preHandler: requireTeamPermission("approvals.policy") },
    async (req, reply) => {
      if (!ownSite(req, reply)) return;
      const { policy } = PolicyBody.parse(req.body);
      await db
        .update(teams)
        .set({ approvalPolicy: policy, updatedAt: new Date() })
        .where(eq(teams.id, req.team!.id));
      await audit({
        teamId: req.team!.id,
        actor: req.user!,
        action: "approval_policy.changed",
        details: { policy },
      });
      return { ok: true, policy };
    },
  );

  // Monthly summary email (goes to the owner; the owner turns it on and off)
  app.patch(
    "/me/team/digest",
    { preHandler: requireTeamPermission("spending.manage") },
    async (req, reply) => {
      if (!ownSite(req, reply)) return;
      const { monthlyDigest } = DigestBody.parse(req.body);
      await db
        .update(teams)
        .set({ monthlyDigest, updatedAt: new Date() })
        .where(eq(teams.id, req.team!.id));
      await audit({
        teamId: req.team!.id,
        actor: req.user!,
        action: "monthly_digest.changed",
        details: { on: monthlyDigest },
      });
      return { ok: true, monthlyDigest };
    },
  );

  // Audit log (owners and moderators): newest first, page by page (before: the time of the
  // previous page's last entry)
  app.get(
    "/me/team/audit",
    { preHandler: requireTeamPermission("members.invite") },
    async (req, reply) => {
      const q = AuditQuery.safeParse(req.query);
      if (!q.success) return reply.code(400).send({ error: "validation" });
      const limit = q.data.limit ?? 50;
      const rows = await db
        .select({
          id: teamAuditLog.id,
          at: teamAuditLog.createdAt,
          actor: teamAuditLog.actorLabel,
          action: teamAuditLog.action,
          target: teamAuditLog.target,
          details: teamAuditLog.details,
        })
        .from(teamAuditLog)
        .where(
          and(
            eq(teamAuditLog.teamId, req.team!.id),
            q.data.before ? lt(teamAuditLog.createdAt, new Date(q.data.before)) : undefined,
          ),
        )
        .orderBy(desc(teamAuditLog.createdAt))
        .limit(limit + 1);
      return {
        entries: rows.slice(0, limit).map((r) => ({ ...r, at: r.at.toISOString() })),
        more: rows.length > limit,
      };
    },
  );

  // Two-step verification requirement for members. To turn it on the owner must meet it
  // (otherwise they couldn't access their own team)
  app.patch(
    "/me/team/security",
    {
      preHandler: requireTeamPermission("security.policy"),
      config: { rateLimit: { max: 20, timeWindow: "15 minutes" } },
    },
    async (req, reply) => {
      if (!ownSite(req, reply)) return;
      const { requireTwoFactor } = SecurityBody.parse(req.body);
      if (requireTwoFactor && !(await meetsTwoFactor(req.user!))) {
        return reply.code(409).send({ error: "owner_needs_two_factor" });
      }
      // Removing the requirement needs re-authentication; turning it on doesn't
      if (!requireTwoFactor && req.team!.requireTwoFactor && !(await requireStepUp(req, reply)))
        return;
      await db
        .update(teams)
        .set({ requireTwoFactor, updatedAt: new Date() })
        .where(eq(teams.id, req.team!.id));
      await audit({
        teamId: req.team!.id,
        actor: req.user!,
        action: "two_factor.changed",
        details: { required: requireTwoFactor },
      });
      return { ok: true, requireTwoFactor };
    },
  );

  // Join request: if accepted the person becomes a member (the owner can change the role later)
  for (const [action, status] of [
    ["accept", "accepted"],
    ["decline", "declined"],
  ] as const) {
    app.post(
      `/me/team/join-requests/:id/${action}`,
      { preHandler: requireTeamPermission("members.invite") },
      async (req, reply) => {
        if (!ownSite(req, reply)) return;
        const p = IdParams.safeParse(req.params);
        if (!p.success) return reply.code(404).send({ error: "not_found" });
        const teamId = req.team!.id;
        const done = await db.transaction(async (tx) => {
          const [jr] = await tx
            .update(teamJoinRequests)
            .set({ status, decidedBy: req.user!.id, decidedAt: new Date() })
            .where(
              and(
                eq(teamJoinRequests.id, p.data.id),
                eq(teamJoinRequests.teamId, teamId),
                eq(teamJoinRequests.status, "pending"),
              ),
            )
            .returning({ userId: teamJoinRequests.userId });
          if (!jr) return false;
          if (status === "accepted") {
            await tx
              .insert(teamMembers)
              .values({ teamId, userId: jr.userId, role: "member" })
              .onConflictDoNothing();
          }
          await audit(
            {
              teamId,
              actor: req.user!,
              action: status === "accepted" ? "join_request.accepted" : "join_request.declined",
              target: await userLabel(jr.userId),
            },
            tx,
          );
          return true;
        });
        if (!done) return reply.code(404).send({ error: "not_found" });
        return { ok: true };
      },
    );
  }

  // Settings: the user's linked GitHub account (how they're recognized when approving tests on a PR)
  app.get("/me/github", { preHandler: requireUser }, async (req) => {
    const gh = await githubOfUser(req.user!.id);
    // accountId: Better Auth account record (to remove the link)
    return { linked: Boolean(gh), login: gh?.login ?? null, accountId: gh?.accountRowId ?? null };
  });

  // Invitation page: sign-in required (the invitation is tied to an email; status can't be told without knowing who it is)
  app.get("/invitations/:token", { preHandler: requireUser }, async (req, reply) => {
    const p = TokenParams.safeParse(req.params);
    if (!p.success) return reply.code(404).send({ state: "invalid" });
    const preview = await previewInvitation(p.data.token, req.user!);
    return reply.code(preview.state === "invalid" ? 404 : 200).send({
      ...preview,
      signedInAs: req.user!.email,
    });
  });

  app.post(
    "/invitations/:token/accept",
    {
      preHandler: requireUser,
      config: { rateLimit: { max: 20, timeWindow: "1 hour" } },
    },
    async (req, reply) => {
      if (!ownSite(req, reply)) return;
      const p = TokenParams.safeParse(req.params);
      if (!p.success) return reply.code(404).send({ error: "invalid" });
      try {
        const res = await acceptInvitation(p.data.token, req.user!, env.requireEmailVerification);
        if (!res.alreadyMember) {
          await audit({ teamId: res.teamId, actor: req.user!, action: "invitation.accepted" });
        }
        setTeamCookie(reply, res.teamId);
        return { ok: true, teamId: res.teamId, alreadyMember: res.alreadyMember };
      } catch (err) {
        return sendTeamError(reply, err);
      }
    },
  );
}
