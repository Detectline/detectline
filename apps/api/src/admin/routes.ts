/**
 * Admin panel endpoints (/admin/*). Protection: admin/guard.ts. Everything is recorded
 * (admin_audit_log): changes with their own category, reads as "view".
 *
 *   GET  /admin/session                lock status (before unlocking)
 *   POST /admin/unlock                 unlock with a 6-digit code
 *   POST /admin/unlock/code            send an unlock code to an admin with email 2FA
 *   POST /admin/lock                   lock
 *   GET  /admin/overview               summary counts
 *   GET  /admin/usage?days=30          tests and model usage per day and per team
 *   GET  /admin/users?q=               users
 *   POST /admin/users                  create a user
 *   POST /admin/users/:id/ban|unban    suspend / unsuspend (sessions are deleted)
 *   GET  /admin/teams?q=&blocked=1     teams and their members
 *   POST /admin/teams/:id/block|unblock  block / unblock tests (teams/run-block.ts)
 *   GET  /admin/anomalies              monitor problems, blocked teams, security events
 *   GET  /admin/logs?source=&category= admin and team records
 */
import { randomBytes } from "node:crypto";
import { and, desc, eq, gte, ilike, inArray, isNotNull, or, sql } from "drizzle-orm";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { auth } from "../auth";
import { db } from "../db/client";
import { session, user } from "../db/auth-schema";
import { adminAuditLog, runs, teamAuditLog, teamMembers, teams } from "../db/schema";
import { normalizeDisplayName } from "../display-name";
import { env } from "../env";
import { findProblems } from "../monitor";
import { fromOwnSite } from "../teams/context";
import { blockRuns, unblockRuns } from "../teams/run-block";
import {
  adminAudit,
  adminLock,
  adminSession,
  adminUnlock,
  adminUnlockCode,
  requireAdmin,
} from "./guard";

const DAY = 86_400_000;
const r2 = (n: number) => Math.round(n * 100) / 100;
const num = (v: unknown) => Number(v ?? 0) || 0;

const IdParam = z.object({ id: z.string().min(1).max(100) });
const TeamIdParam = z.object({ id: z.string().uuid() });

/** A team record's category (from the action's prefix). */
export function teamActionCategory(action: string): string {
  if (/^(run\.)/.test(action)) return "runs";
  if (/^(team_limit\.|monthly_digest\.|member\.limit)/.test(action)) return "limits";
  if (/^(two_factor\.|approval_policy\.|api_key\.|model_key\.)/.test(action)) return "security";
  if (/^(project\.|installation\.|issue\.|retention\.)/.test(action)) return "project";
  if (/^(team\.exported)/.test(action)) return "data";
  return "team";
}

export async function adminRoutes(app: FastifyInstance) {
  const guarded = {
    preHandler: requireAdmin,
    config: { rateLimit: { max: 120, timeWindow: "1 minute" } },
  };
  // Changes must come from the panel's own site (the X-Admin-Key header can't be sent cross-site
  // from a browser without CORS anyway; this is an extra check)
  const ownSite = async (req: FastifyRequest) => {
    if (!fromOwnSite(req)) throw Object.assign(new Error("forbidden"), { statusCode: 403 });
  };
  const mutating = {
    preHandler: [requireAdmin, ownSite],
    config: { rateLimit: { max: 30, timeWindow: "1 minute" } },
  };

  app.get(
    "/admin/session",
    { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
    adminSession,
  );
  app.post(
    "/admin/unlock",
    { config: { rateLimit: { max: 10, timeWindow: "15 minutes" } } },
    adminUnlock,
  );
  app.post(
    "/admin/unlock/code",
    { config: { rateLimit: { max: 5, timeWindow: "15 minutes" } } },
    adminUnlockCode,
  );
  app.post("/admin/lock", mutating, adminLock);

  app.get("/admin/overview", guarded, async (req) => {
    await adminAudit(req, { category: "view", action: "overview.viewed" });
    const since30 = new Date(Date.now() - 30 * DAY);
    const since24 = new Date(Date.now() - DAY);
    const [[u], [t], [r], [usage], [blocked], problems] = await Promise.all([
      db
        .select({
          total: sql<number>`count(*)::int`,
          new30: sql<number>`count(*) filter (where ${user.createdAt} >= ${since30})::int`,
          banned: sql<number>`count(*) filter (where ${user.bannedAt} is not null)::int`,
        })
        .from(user),
      db.select({ total: sql<number>`count(*)::int` }).from(teams),
      db
        .select({
          last24: sql<number>`count(*) filter (where ${runs.createdAt} >= ${since24})::int`,
          active: sql<number>`count(*) filter (where ${runs.status} in ('queued', 'running'))::int`,
          failed24: sql<number>`count(*) filter (where ${runs.createdAt} >= ${since24} and ${runs.status} = 'failed')::int`,
          errors24: sql<number>`count(*) filter (where ${runs.createdAt} >= ${since24} and ${runs.status} = 'error')::int`,
        })
        .from(runs),
      db
        .select({
          cost: sql<number>`coalesce(sum(${runs.costUsd}) filter (where ${runs.createdAt} >= ${since30}), 0)::float`,
        })
        .from(runs),
      db
        .select({ n: sql<number>`count(*)::int` })
        .from(teams)
        .where(isNotNull(teams.runsBlockedAt)),
      findProblems().then(
        (f) => f.problems.length,
        () => null,
      ),
    ]);
    return {
      users: { total: u?.total ?? 0, new30: u?.new30 ?? 0, banned: u?.banned ?? 0 },
      teams: { total: t?.total ?? 0, blocked: blocked?.n ?? 0 },
      runs: r ?? { last24: 0, active: 0, failed24: 0, errors24: 0 },
      last30: { modelCostUsd: r2(num(usage?.cost)) },
      problems,
    };
  });

  app.get<{ Querystring: { days?: string } }>("/admin/usage", guarded, async (req) => {
    const days = Math.min(365, Math.max(1, Math.floor(Number(req.query.days) || 30)));
    await adminAudit(req, { category: "view", action: "usage.viewed", details: { days } });
    const since = new Date(Date.now() - (days - 1) * DAY);
    since.setUTCHours(0, 0, 0, 0);
    const day = sql<string>`to_char(${runs.createdAt} at time zone 'UTC', 'YYYY-MM-DD')`;
    const perDay = await db
      .select({
        day,
        runs: sql<number>`count(*)::int`,
        cost: sql<number>`coalesce(sum(${runs.costUsd}), 0)::float`,
      })
      .from(runs)
      .where(gte(runs.createdAt, since))
      .groupBy(sql`1`);
    const byDay = new Map(perDay.map((d) => [d.day, d]));
    const series = Array.from({ length: days }, (_, i) => {
      const date = new Date(since.getTime() + i * DAY).toISOString().slice(0, 10);
      const d = byDay.get(date);
      return { date, runs: d?.runs ?? 0, modelCostUsd: r2(num(d?.cost)) };
    });
    const totals = {
      runs: series.reduce((a, r) => a + r.runs, 0),
      modelCostUsd: r2(series.reduce((a, r) => a + r.modelCostUsd, 0)),
    };
    // The 25 teams with the most model usage in the same range
    const byTeam = await db
      .select({
        teamId: teams.id,
        name: teams.name,
        runs: sql<number>`count(${runs.id})::int`,
        cost: sql<number>`coalesce(sum(${runs.costUsd}), 0)::float`,
      })
      .from(runs)
      .innerJoin(teams, eq(teams.id, runs.teamId))
      .where(gte(runs.createdAt, since))
      .groupBy(teams.id, teams.name)
      .orderBy(desc(sql`4`))
      .limit(25);
    return {
      days,
      series,
      totals,
      teams: byTeam.map((t) => ({
        teamId: t.teamId,
        name: t.name,
        runs: t.runs,
        modelCostUsd: r2(num(t.cost)),
      })),
    };
  });

  app.get<{ Querystring: { q?: string } }>("/admin/users", guarded, async (req) => {
    const q = (req.query.q ?? "").trim().slice(0, 100);
    await adminAudit(req, { category: "view", action: "users.viewed", details: q ? { q } : {} });
    const like = `%${q.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
    const rows = await db
      .select({
        id: user.id,
        name: user.name,
        email: user.email,
        emailVerified: user.emailVerified,
        twoFactorEnabled: user.twoFactorEnabled,
        bannedAt: user.bannedAt,
        banReason: user.banReason,
        createdAt: user.createdAt,
        teams: sql<number>`(select count(*) from team_members m where m.user_id = ${user.id})::int`,
        lastSeenAt: sql<
          string | null
        >`(select max(s.updated_at) from session s where s.user_id = ${user.id})`,
      })
      .from(user)
      .where(q ? or(ilike(user.email, like), ilike(user.name, like)) : undefined)
      .orderBy(desc(user.createdAt))
      .limit(100);
    return {
      users: rows.map((r) => ({ ...r, isAdmin: env.adminEmails.includes(r.email.toLowerCase()) })),
    };
  });

  const CreateUser = z.object({
    name: z.string().min(1).max(200),
    email: z.string().trim().toLowerCase().email().max(254),
    password: z.string().min(10).max(128).optional(),
  });
  app.post("/admin/users", mutating, async (req, reply) => {
    const body = CreateUser.parse(req.body);
    const name = normalizeDisplayName(body.name);
    if (!name) return reply.code(400).send({ error: "invalid_name" });
    const [exists] = await db.select({ id: user.id }).from(user).where(eq(user.email, body.email));
    if (exists) return reply.code(409).send({ error: "email_taken" });
    // Without a password a random one is generated and shown once
    const password = body.password ?? randomBytes(12).toString("base64url");
    const ctx = await auth.$context;
    const created = await ctx.internalAdapter.createUser(
      { name, email: body.email, emailVerified: true },
      { method: "admin" } as never,
    );
    await ctx.internalAdapter.linkAccount({
      userId: created.id,
      providerId: "credential",
      accountId: created.id,
      password: await ctx.password.hash(password),
    });
    await adminAudit(req, {
      category: "user",
      action: "user.created",
      target: body.email,
      details: { userId: created.id, generatedPassword: !body.password },
    });
    return reply.code(201).send({
      id: created.id,
      email: body.email,
      ...(!body.password && { password }),
    });
  });

  const BanBody = z.object({ reason: z.string().trim().min(3).max(500) });
  app.post("/admin/users/:id/ban", mutating, async (req, reply) => {
    const { id } = IdParam.parse(req.params);
    const { reason } = BanBody.parse(req.body);
    const [u] = await db
      .select({ id: user.id, email: user.email })
      .from(user)
      .where(eq(user.id, id));
    if (!u) return reply.code(404).send({ error: "not_found" });
    // Admins can't be suspended (not even themselves): a stolen admin session can't lock out the others
    if (env.adminEmails.includes(u.email.toLowerCase()))
      return reply.code(409).send({ error: "cannot_ban_admin" });
    await db.transaction(async (tx) => {
      await tx.update(user).set({ bannedAt: new Date(), banReason: reason }).where(eq(user.id, id));
      await tx.delete(session).where(eq(session.userId, id));
    });
    await adminAudit(req, {
      category: "user",
      action: "user.banned",
      target: u.email,
      details: { userId: id, reason },
    });
    return { ok: true };
  });

  app.post("/admin/users/:id/unban", mutating, async (req, reply) => {
    const { id } = IdParam.parse(req.params);
    const [u] = await db
      .update(user)
      .set({ bannedAt: null, banReason: null })
      .where(eq(user.id, id))
      .returning({ email: user.email });
    if (!u) return reply.code(404).send({ error: "not_found" });
    await adminAudit(req, {
      category: "user",
      action: "user.unbanned",
      target: u.email,
      details: { userId: id },
    });
    return { ok: true };
  });

  app.get<{ Querystring: { q?: string; blocked?: string } }>(
    "/admin/teams",
    guarded,
    async (req) => {
      const q = (req.query.q ?? "").trim().slice(0, 100);
      const blockedOnly = req.query.blocked === "1";
      await adminAudit(req, {
        category: "view",
        action: "teams.viewed",
        details: { ...(q && { q }), ...(blockedOnly && { blocked: true }) },
      });
      const like = `%${q.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
      const rows = await db
        .select({
          id: teams.id,
          name: teams.name,
          personal: teams.personal,
          createdAt: teams.createdAt,
          runsBlockedAt: teams.runsBlockedAt,
          runsBlockedReason: teams.runsBlockedReason,
          hasModelKey: sql<boolean>`${teams.anthropicKeyEnc} is not null`,
          runs30: sql<number>`(select count(*) from runs r where r.team_id = ${teams.id} and r.created_at >= now() - interval '30 days')::int`,
        })
        .from(teams)
        .where(
          and(
            q
              ? or(
                  ilike(teams.name, like),
                  sql`exists (select 1 from team_members m join "user" u on u.id = m.user_id
                     where m.team_id = ${teams.id} and u.email ilike ${like})`,
                )
              : undefined,
            blockedOnly ? isNotNull(teams.runsBlockedAt) : undefined,
          ),
        )
        .orderBy(desc(teams.runsBlockedAt), desc(teams.createdAt))
        .limit(100);
      const members = rows.length
        ? await db
            .select({
              teamId: teamMembers.teamId,
              userId: user.id,
              name: user.name,
              email: user.email,
              role: teamMembers.role,
              twoFactorEnabled: user.twoFactorEnabled,
              bannedAt: user.bannedAt,
            })
            .from(teamMembers)
            .innerJoin(user, eq(user.id, teamMembers.userId))
            .where(
              inArray(
                teamMembers.teamId,
                rows.map((r) => r.id),
              ),
            )
        : [];
      return {
        teams: rows.map((t) => ({
          ...t,
          members: members.filter((m) => m.teamId === t.id).map(({ teamId: _t, ...m }) => m),
        })),
      };
    },
  );

  const ReasonBody = z.object({ reason: z.string().trim().min(3).max(500) });
  app.post("/admin/teams/:id/block", mutating, async (req, reply) => {
    const { id } = TeamIdParam.parse(req.params);
    const { reason } = ReasonBody.parse(req.body);
    const [t] = await db.select({ name: teams.name }).from(teams).where(eq(teams.id, id));
    if (!t) return reply.code(404).send({ error: "not_found" });
    await blockRuns(id, `Admin: ${reason}`);
    await adminAudit(req, {
      category: "team",
      action: "team.runs_blocked",
      target: t.name,
      details: { teamId: id, reason },
    });
    return { ok: true };
  });

  app.post("/admin/teams/:id/unblock", mutating, async (req, reply) => {
    const { id } = TeamIdParam.parse(req.params);
    const [t] = await db
      .select({ name: teams.name, reason: teams.runsBlockedReason })
      .from(teams)
      .where(eq(teams.id, id));
    if (!t) return reply.code(404).send({ error: "not_found" });
    await unblockRuns(id);
    await adminAudit(req, {
      category: "team",
      action: "team.runs_unblocked",
      target: t.name,
      details: { teamId: id, previousReason: t.reason },
    });
    return { ok: true };
  });

  app.get("/admin/anomalies", guarded, async (req) => {
    await adminAudit(req, { category: "view", action: "anomalies.viewed" });
    const since = new Date(Date.now() - 7 * DAY);
    const [found, blocked, security] = await Promise.all([
      findProblems().catch(() => null),
      db
        .select({
          id: teams.id,
          name: teams.name,
          at: teams.runsBlockedAt,
          reason: teams.runsBlockedReason,
        })
        .from(teams)
        .where(isNotNull(teams.runsBlockedAt))
        .orderBy(desc(teams.runsBlockedAt))
        .limit(100),
      db
        .select()
        .from(adminAuditLog)
        .where(
          and(
            gte(adminAuditLog.createdAt, since),
            or(eq(adminAuditLog.category, "security"), eq(adminAuditLog.action, "unlock.failed")),
          ),
        )
        .orderBy(desc(adminAuditLog.createdAt))
        .limit(100),
    ]);
    return {
      problems: found?.problems ?? null,
      blocked,
      security,
    };
  });

  app.get<{ Querystring: { source?: string; category?: string; q?: string } }>(
    "/admin/logs",
    guarded,
    async (req) => {
      const source = req.query.source === "team" ? "team" : "admin";
      const category = (req.query.category ?? "").slice(0, 30);
      const q = (req.query.q ?? "").trim().slice(0, 100);
      await adminAudit(req, {
        category: "view",
        action: "logs.viewed",
        details: { source, ...(category && { category }), ...(q && { q }) },
      });
      const like = `%${q.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
      if (source === "admin") {
        const rows = await db
          .select()
          .from(adminAuditLog)
          .where(
            and(
              category ? eq(adminAuditLog.category, category) : undefined,
              q
                ? or(
                    ilike(adminAuditLog.action, like),
                    ilike(adminAuditLog.target, like),
                    ilike(adminAuditLog.actorEmail, like),
                  )
                : undefined,
            ),
          )
          .orderBy(desc(adminAuditLog.createdAt))
          .limit(300);
        return {
          source,
          entries: rows.map((r) => ({
            id: r.id,
            at: r.createdAt,
            category: r.category,
            action: r.action,
            actor: r.actorEmail ?? "unknown",
            target: r.target,
            details: r.details,
            ip: r.ip,
          })),
        };
      }
      const rows = await db
        .select({
          id: teamAuditLog.id,
          at: teamAuditLog.createdAt,
          action: teamAuditLog.action,
          actor: teamAuditLog.actorLabel,
          target: teamAuditLog.target,
          details: teamAuditLog.details,
          team: teams.name,
        })
        .from(teamAuditLog)
        .innerJoin(teams, eq(teams.id, teamAuditLog.teamId))
        .where(
          q
            ? or(
                ilike(teamAuditLog.action, like),
                ilike(teamAuditLog.target, like),
                ilike(teamAuditLog.actorLabel, like),
                ilike(teams.name, like),
              )
            : undefined,
        )
        .orderBy(desc(teamAuditLog.createdAt))
        .limit(500);
      const entries = rows
        .map((r) => ({ ...r, category: teamActionCategory(r.action), ip: null }))
        .filter((r) => !category || r.category === category)
        .slice(0, 300);
      return { source, entries };
    },
  );
}
