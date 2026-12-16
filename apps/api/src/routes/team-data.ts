/**
 * The team's data:
 *
 *   GET   /me/team/data        retention setting (every team member can see it)
 *   PATCH /me/team/retention   retention period { retentionDays: 30 | 90 | 365 | null }   owner
 *   GET   /me/team/export      all of the team's data as a single JSON file                owner
 *
 * The export has no secret values: encrypted columns (*Enc), API key hashes and test account
 * passwords are never written. Model usage (tokens, API cost on the team's key) is included.
 * Screenshots and videos aren't in the file; they're downloaded from the test page.
 */
import { clientIp } from "../client-ip";
import type { FastifyInstance } from "fastify";
import { asc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client";
import { user } from "../db/auth-schema";
import {
  apiKeys,
  githubInstallations,
  githubRepos,
  projectNotes,
  repoSettings,
  runs,
  scheduledTests,
  teamAuditLog,
  teamMembers,
  teams,
  testAccounts,
} from "../db/schema";
import { RETENTION_DAYS } from "../runs/retention";
import { audit } from "../teams/audit";
import { fromOwnSite, requireTeam, requireTeamPermission } from "../teams/context";

const RetentionBody = z.object({
  retentionDays: z
    .number()
    .refine((d) => (RETENTION_DAYS as readonly number[]).includes(d))
    .nullable(),
});

/** Drops secret or internal fields: *Enc, key hashes and the logo blob. */
const INTERNAL = new Set(["hash", "logo"]);
export function publicFields<T extends Record<string, unknown>>(row: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(row).filter(([k]) => !k.endsWith("Enc") && !INTERNAL.has(k)),
  ) as Partial<T>;
}

export async function teamDataRoutes(app: FastifyInstance) {
  app.get("/me/team/data", { preHandler: requireTeam }, async (req) => {
    const [t] = await db
      .select({ retentionDays: teams.retentionDays })
      .from(teams)
      .where(eq(teams.id, req.team!.id));
    return { retentionDays: t?.retentionDays ?? null };
  });

  app.patch(
    "/me/team/retention",
    { preHandler: requireTeamPermission("security.policy") },
    async (req, reply) => {
      if (!fromOwnSite(req)) return reply.code(403).send({ error: "forbidden" });
      const b = RetentionBody.safeParse(req.body);
      if (!b.success) return reply.code(400).send({ error: "invalid_retention" });
      await db
        .update(teams)
        .set({ retentionDays: b.data.retentionDays, updatedAt: new Date() })
        .where(eq(teams.id, req.team!.id));
      await audit({
        teamId: req.team!.id,
        actor: req.user!,
        action: "retention.changed",
        details: { retentionDays: b.data.retentionDays },
      });
      return { retentionDays: b.data.retentionDays };
    },
  );

  app.get(
    "/me/team/export",
    {
      preHandler: requireTeamPermission("security.policy"),
      config: {
        rateLimit: {
          max: 3,
          timeWindow: "1 hour",
          hook: "preHandler",
          keyGenerator: (req) => `export:${req.team?.id ?? clientIp(req)}`,
        },
      },
    },
    async (req, reply) => {
      const teamId = req.team!.id;
      const [team] = await db.select().from(teams).where(eq(teams.id, teamId));
      const members = await db
        .select({
          name: user.name,
          email: user.email,
          role: teamMembers.role,
          monthlyLimitUsd: teamMembers.monthlyLimitUsd,
          joinedAt: teamMembers.createdAt,
        })
        .from(teamMembers)
        .innerJoin(user, eq(user.id, teamMembers.userId))
        .where(eq(teamMembers.teamId, teamId))
        .orderBy(asc(teamMembers.createdAt));
      const installations = await db
        .select({ id: githubInstallations.id, account: githubInstallations.accountLogin })
        .from(githubInstallations)
        .where(eq(githubInstallations.teamId, teamId));
      const repos = installations.length
        ? await db
            .select({ id: githubRepos.id, name: githubRepos.fullName })
            .from(githubRepos)
            .where(
              inArray(
                githubRepos.installationId,
                installations.map((i) => i.id),
              ),
            )
        : [];
      const repoIds = repos.map((r) => r.id);
      const byRepo = <T extends { repoId: number }>(rows: T[]) =>
        repos.map((r) => ({
          project: r.name,
          items: rows.filter((x) => x.repoId === r.id).map(publicFields),
        }));
      const [settings, accounts, notes, schedules] = repoIds.length
        ? await Promise.all([
            db.select().from(repoSettings).where(inArray(repoSettings.repoId, repoIds)),
            db
              .select({
                repoId: testAccounts.repoId,
                label: testAccounts.label,
                username: testAccounts.username,
                loginUrl: testAccounts.loginUrl,
                notes: testAccounts.notes,
              })
              .from(testAccounts)
              .where(inArray(testAccounts.repoId, repoIds)),
            db.select().from(projectNotes).where(inArray(projectNotes.repoId, repoIds)),
            db.select().from(scheduledTests).where(eq(scheduledTests.teamId, teamId)),
          ])
        : [[], [], [], []];
      const [teamRuns, log, keys] = await Promise.all([
        db.select().from(runs).where(eq(runs.teamId, teamId)).orderBy(asc(runs.createdAt)),
        db
          .select()
          .from(teamAuditLog)
          .where(eq(teamAuditLog.teamId, teamId))
          .orderBy(asc(teamAuditLog.createdAt)),
        db.select().from(apiKeys).where(eq(apiKeys.teamId, teamId)),
      ]);
      const out = {
        exportedAt: new Date().toISOString(),
        format: "detectline-team-export/1",
        team: team ? publicFields(team) : null,
        members,
        githubInstallations: installations,
        projects: repos.map((r) => ({
          ...r,
          settings: publicFields(settings.find((s) => s.repoId === r.id) ?? { repoId: r.id }),
        })),
        testAccounts: byRepo(accounts),
        projectNotes: byRepo(notes),
        scheduledTests: schedules.map(publicFields),
        runs: teamRuns.map(publicFields),
        auditLog: log.map(publicFields),
        apiKeys: keys.map(publicFields),
      };
      await audit({
        teamId,
        actor: req.user!,
        action: "team.exported",
        details: { runs: teamRuns.length },
      });
      const day = new Date().toISOString().slice(0, 10);
      return reply
        .header("content-type", "application/json; charset=utf-8")
        .header("cache-control", "private, no-store")
        .header("content-disposition", `attachment; filename="detectline-team-${day}.json"`)
        .send(JSON.stringify(out, null, 2));
    },
  );
}
