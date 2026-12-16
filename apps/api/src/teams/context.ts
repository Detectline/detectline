/**
 * The request's team: the team the user selected (dl_team cookie) or their first team. Every user
 * has at least one team; if they have none, their own team (owner) is created.
 *
 * Protecting an endpoint:
 *   app.get("/x", { preHandler: requireTeam }, ...)                       membership is enough
 *   app.put("/x", { preHandler: requireTeamPermission("project.settings") }, ...)
 *
 * If the user isn't a member of the cookie's team (removed, team deleted) it silently falls back to
 * the first team: another team's data is never shown.
 */
import type { FastifyReply, FastifyRequest } from "fastify";
import { and, asc, eq, sql } from "drizzle-orm";
import { db } from "../db/client";
import { account, teamMembers, teams } from "../db/schema";
import { env } from "../env";
import { requireUser } from "../require-user";
import type { ApprovalPolicy } from "./approval-gate";
import { allowedInPersonal, can, isTeamRole, type TeamAction, type TeamRole } from "./roles";

export const TEAM_COOKIE = "dl_team";
const COOKIE_MAX_AGE_S = 365 * 24 * 60 * 60;

export interface TeamContext {
  id: string;
  name: string;
  role: TeamRole;
  /** The team requires two-step verification from members (teams.require_two_factor). */
  requireTwoFactor: boolean;
  /** The user's personal account (not a team): no members, invitations, roles or deletion (roles.ts). */
  personal: boolean;
}

declare module "fastify" {
  interface FastifyRequest {
    team?: TeamContext;
    /** The team requires 2FA but the user hasn't turned it on: only allowed endpoints work. */
    twoFactorBlocked?: boolean;
  }
  interface FastifyContextConfig {
    /** Also works when the team requires 2FA and the user hasn't turned it on (team list, leaving). */
    allowWithoutTwoFactor?: boolean;
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The selected team id from the request cookie (absent if not a valid uuid). */
export function teamIdFromCookie(cookieHeader: string | undefined): string | undefined {
  for (const part of (cookieHeader ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === TEAM_COOKIE) {
      const value = decodeURIComponent(v.join("="));
      return UUID_RE.test(value) ? value : undefined;
    }
  }
  return undefined;
}

/** Writes the selected team to the cookie (it's the web's own cookie: requests come through the web). */
export function setTeamCookie(reply: FastifyReply, teamId: string | null) {
  const secure = env.webOrigin.startsWith("https://") ? "; Secure" : "";
  reply.header(
    "set-cookie",
    teamId
      ? `${TEAM_COOKIE}=${teamId}; Path=/; Max-Age=${COOKIE_MAX_AGE_S}; HttpOnly; SameSite=Lax${secure}`
      : `${TEAM_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${secure}`,
  );
}

/** Teams the user is a member of, in joining order. */
export async function teamsOf(userId: string): Promise<TeamContext[]> {
  const rows = await db
    .select({
      id: teams.id,
      name: teams.name,
      role: teamMembers.role,
      requireTwoFactor: teams.requireTwoFactor,
      personal: teams.personal,
    })
    .from(teamMembers)
    .innerJoin(teams, eq(teams.id, teamMembers.teamId))
    .where(eq(teamMembers.userId, userId))
    .orderBy(asc(teamMembers.createdAt), asc(teams.createdAt));
  return rows.filter((r): r is TeamContext => isTeamRole(r.role));
}

/** The user's role in this team; null if not a member. */
export async function roleIn(teamId: string, userId: string): Promise<TeamRole | null> {
  const [row] = await db
    .select({ role: teamMembers.role })
    .from(teamMembers)
    .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, userId)));
  return row && isTeamRole(row.role) ? row.role : null;
}

/** Default team name: a plain name rather than a possessive form. */
export const defaultTeamName = (u: { name?: string | null; email: string }) =>
  `${(u.name?.trim() || u.email.split("@")[0] || "My").slice(0, 60)}'s team`;

/** The personal account's name: the user's name (the UI shows "Personal"). */
export const personalAccountName = (u: { name?: string | null; email: string }) =>
  (u.name?.trim() || u.email.split("@")[0] || "Personal").slice(0, 80);

/**
 * Creates the user's personal account if missing (owner, single member); otherwise does nothing. No
 * team is created at sign-up: projects and API keys belong to the personal account first; the user
 * can create a team with its own projects if they want. On a personal account only the owner can
 * approve tests ("members"); no join requests open for non-members.
 */
export async function ensurePersonalAccount(u: {
  id: string;
  name?: string | null;
  email: string;
}): Promise<void> {
  await db.transaction(async (tx) => {
    // Two concurrent requests for the same user shouldn't create two accounts
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`team:${u.id}`}))`);
    const [existing] = await tx
      .select({ id: teams.id })
      .from(teams)
      .where(and(eq(teams.createdBy, u.id), eq(teams.personal, true)))
      .limit(1);
    if (existing) return;
    const [team] = await tx
      .insert(teams)
      .values({
        name: personalAccountName(u),
        createdBy: u.id,
        personal: true,
        approvalPolicy: "members",
      })
      .returning({ id: teams.id });
    await tx.insert(teamMembers).values({ teamId: team!.id, userId: u.id, role: "owner" });
  });
}

/** The user's team for this request: the cookie's (if a member) or their first team. */
export async function resolveTeam(
  u: { id: string; name?: string | null; email: string },
  cookieHeader: string | undefined,
): Promise<TeamContext> {
  let list = await teamsOf(u.id);
  if (!list.some((t) => t.personal)) {
    await ensurePersonalAccount(u);
    list = await teamsOf(u.id);
  }
  const wanted = teamIdFromCookie(cookieHeader);
  return list.find((t) => t.id === wanted) ?? list[0]!;
}

/**
 * Whether the user meets the team's two-step verification requirement: 2FA on, or the account has
 * no password (GitHub-only sign-in; then GitHub's own verification applies and 2FA can't be turned
 * on here).
 */
export async function meetsTwoFactor(u: {
  id: string;
  twoFactorEnabled?: boolean | null;
}): Promise<boolean> {
  if (u.twoFactorEnabled === true) return true;
  const [pw] = await db
    .select({ id: account.id })
    .from(account)
    .where(and(eq(account.userId, u.id), eq(account.providerId, "credential")))
    .limit(1);
  return !pw;
}

/**
 * Requires sign-in and writes the request's team to `req.team`. If the team requires 2FA and the
 * user hasn't turned it on, 403 two_factor_required (unless the route says `allowWithoutTwoFactor`).
 */
export async function requireTeam(req: FastifyRequest, reply: FastifyReply) {
  await requireUser(req, reply);
  if (reply.sent || !req.user) return;
  req.team = await resolveTeam(req.user, req.headers.cookie);
  req.twoFactorBlocked = req.team.requireTwoFactor && !(await meetsTwoFactor(req.user));
  if (req.twoFactorBlocked && !req.routeOptions.config?.allowWithoutTwoFactor) {
    return reply.code(403).send({ error: "two_factor_required", team: req.team.name });
  }
}

/**
 * Sign-in + team + permission for this action (otherwise 403 forbidden_role). Team-only actions
 * (members, invitations, roles, deletion, name) can't be done on a personal account: 403 personal_account.
 */
export function requireTeamPermission(action: TeamAction) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    await requireTeam(req, reply);
    if (reply.sent || !req.team) return;
    if (req.team.personal && !allowedInPersonal(action)) {
      return reply.code(403).send({ error: "personal_account", action });
    }
    if (!can(req.team.role, action)) {
      return reply.code(403).send({ error: "forbidden_role", role: req.team.role, action });
    }
  };
}

/** Is the changing request coming from our own site? (CSRF; the browser sends Origin) */
export function fromOwnSite(req: FastifyRequest): boolean {
  return req.headers.origin === env.webOrigin;
}
