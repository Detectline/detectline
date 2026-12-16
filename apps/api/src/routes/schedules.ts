/**
 * Scheduled tests (Projects page; runs/schedules.ts):
 *
 *   GET    /me/projects/:repoId/schedules           list, last result and next time
 *   POST   /me/projects/:repoId/schedules           new (owner, moderator)
 *   PATCH  /me/projects/:repoId/schedules/:id       edit, turn on / off
 *   DELETE /me/projects/:repoId/schedules/:id
 *   POST   /me/projects/:repoId/schedules/:id/run   run now (starts within a minute)
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { and, asc, count, eq } from "drizzle-orm";
import { z } from "zod";
import { RunDevice } from "@detectline/shared";
import { assertPublicUrl, UnsafeUrlError } from "@detectline/shared/net";
import { db } from "../db/client";
import { runs, scheduledTests } from "../db/schema";
import { findTeamRepo } from "../runs/project-notes";
import { MAX_SCHEDULES_PER_REPO, SCHEDULE_INTERVALS } from "../runs/schedules";
import { audit } from "../teams/audit";
import { fromOwnSite, requireTeam, requireTeamPermission } from "../teams/context";

const RepoParams = z.object({ repoId: z.coerce.number().int().positive() });
const ItemParams = RepoParams.extend({ id: z.string().uuid() });
const Interval = z.coerce
  .number()
  .int()
  .refine((n) => (SCHEDULE_INTERVALS as readonly number[]).includes(n), "interval");
const Fields = z.object({
  name: z.string().trim().min(1).max(80),
  url: z
    .string()
    .trim()
    .max(500)
    .url()
    .refine((u) => u.startsWith("https://"), "https"),
  instructions: z.string().trim().min(10).max(2000),
  intervalHours: Interval,
  device: RunDevice.default("desktop"),
});
// zod 4: .default() inside partial() still applies; PATCH shouldn't overwrite device
const Patch = Fields.partial().extend({
  device: RunDevice.optional(),
  enabled: z.boolean().optional(),
});

async function repoOf(req: FastifyRequest, reply: FastifyReply) {
  const p = RepoParams.safeParse(req.params);
  const repo = p.success ? await findTeamRepo(req.team!.id, p.data.repoId) : null;
  if (!repo) {
    await reply.code(404).send({ error: "not_found" });
    return null;
  }
  return repo;
}

async function publicUrl(url: string, reply: FastifyReply): Promise<boolean> {
  try {
    await assertPublicUrl(url);
    return true;
  } catch (err) {
    if (err instanceof UnsafeUrlError) {
      await reply.code(400).send({ error: "url_not_allowed" });
      return false;
    }
    throw err;
  }
}

export async function scheduleRoutes(app: FastifyInstance) {
  app.get("/me/projects/:repoId/schedules", { preHandler: requireTeam }, async (req, reply) => {
    const repo = await repoOf(req, reply);
    if (!repo) return;
    const rows = await db
      .select({ s: scheduledTests, runStatus: runs.status, runCreatedAt: runs.createdAt })
      .from(scheduledTests)
      .leftJoin(runs, eq(runs.id, scheduledTests.lastRunId))
      .where(and(eq(scheduledTests.teamId, req.team!.id), eq(scheduledTests.repoId, repo.id)))
      .orderBy(asc(scheduledTests.createdAt));
    return {
      schedules: rows.map(({ s, runStatus }) => ({
        id: s.id,
        name: s.name,
        url: s.url,
        instructions: s.instructions,
        device: s.device,
        intervalHours: s.intervalHours,
        enabled: s.enabled,
        nextRunAt: s.nextRunAt.toISOString(),
        lastRunAt: s.lastRunAt?.toISOString() ?? null,
        lastRunId: s.lastRunId,
        // While running, the run's status; once finished or if it didn't run, the test's last status
        lastStatus: s.lastStatus ?? runStatus ?? null,
      })),
      max: MAX_SCHEDULES_PER_REPO,
      intervals: SCHEDULE_INTERVALS,
    };
  });

  app.post(
    "/me/projects/:repoId/schedules",
    { preHandler: requireTeamPermission("project.settings") },
    async (req, reply) => {
      if (!fromOwnSite(req)) return reply.code(403).send({ error: "forbidden" });
      const repo = await repoOf(req, reply);
      if (!repo) return;
      const b = Fields.safeParse(req.body);
      if (!b.success) return reply.code(400).send({ error: "invalid" });
      if (!(await publicUrl(b.data.url, reply))) return;
      const [n] = await db
        .select({ n: count() })
        .from(scheduledTests)
        .where(eq(scheduledTests.repoId, repo.id));
      if ((n?.n ?? 0) >= MAX_SCHEDULES_PER_REPO) {
        return reply.code(409).send({ error: "too_many" });
      }
      const [row] = await db
        .insert(scheduledTests)
        .values({
          ...b.data,
          teamId: req.team!.id,
          repoId: repo.id,
          repoFullName: repo.fullName,
          // First run within a minute, so it's clear right away that the new test works
          nextRunAt: new Date(),
          createdBy: req.user!.id,
        })
        .returning({ id: scheduledTests.id });
      await audit({
        teamId: req.team!.id,
        actor: req.user!,
        action: "project.setting_changed",
        target: repo.fullName,
        details: { setting: `scheduled test "${b.data.name}"`, change: "added" },
      });
      return reply.code(201).send({ id: row!.id });
    },
  );

  app.patch(
    "/me/projects/:repoId/schedules/:id",
    { preHandler: requireTeamPermission("project.settings") },
    async (req, reply) => {
      if (!fromOwnSite(req)) return reply.code(403).send({ error: "forbidden" });
      const repo = await repoOf(req, reply);
      if (!repo) return;
      const p = ItemParams.safeParse(req.params);
      const b = Patch.safeParse(req.body);
      if (!p.success || !b.success) return reply.code(400).send({ error: "invalid" });
      if (b.data.url && !(await publicUrl(b.data.url, reply))) return;
      const [row] = await db
        .update(scheduledTests)
        .set({
          ...b.data,
          // A test turned back on or with a changed interval runs within a minute
          ...(b.data.enabled === true || b.data.intervalHours ? { nextRunAt: new Date() } : {}),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(scheduledTests.id, p.data.id),
            eq(scheduledTests.teamId, req.team!.id),
            eq(scheduledTests.repoId, repo.id),
          ),
        )
        .returning({ name: scheduledTests.name });
      if (!row) return reply.code(404).send({ error: "not_found" });
      await audit({
        teamId: req.team!.id,
        actor: req.user!,
        action: "project.setting_changed",
        target: repo.fullName,
        details: {
          setting: `scheduled test "${row.name}"`,
          change: b.data.enabled === false ? "removed" : "updated",
        },
      });
      return { ok: true };
    },
  );

  app.delete(
    "/me/projects/:repoId/schedules/:id",
    { preHandler: requireTeamPermission("project.settings") },
    async (req, reply) => {
      if (!fromOwnSite(req)) return reply.code(403).send({ error: "forbidden" });
      const repo = await repoOf(req, reply);
      if (!repo) return;
      const p = ItemParams.safeParse(req.params);
      if (!p.success) return reply.code(404).send({ error: "not_found" });
      const [row] = await db
        .delete(scheduledTests)
        .where(
          and(
            eq(scheduledTests.id, p.data.id),
            eq(scheduledTests.teamId, req.team!.id),
            eq(scheduledTests.repoId, repo.id),
          ),
        )
        .returning({ name: scheduledTests.name });
      if (!row) return reply.code(404).send({ error: "not_found" });
      await audit({
        teamId: req.team!.id,
        actor: req.user!,
        action: "project.setting_changed",
        target: repo.fullName,
        details: { setting: `scheduled test "${row.name}"`, change: "removed" },
      });
      return { ok: true };
    },
  );

  // Run now: running costs money, so the project settings permission is required
  app.post(
    "/me/projects/:repoId/schedules/:id/run",
    {
      preHandler: requireTeamPermission("project.settings"),
      config: { rateLimit: { max: 10, timeWindow: "10 minutes" } },
    },
    async (req, reply) => {
      if (!fromOwnSite(req)) return reply.code(403).send({ error: "forbidden" });
      const repo = await repoOf(req, reply);
      if (!repo) return;
      const p = ItemParams.safeParse(req.params);
      if (!p.success) return reply.code(404).send({ error: "not_found" });
      const [row] = await db
        .update(scheduledTests)
        .set({ nextRunAt: new Date(), updatedAt: new Date() })
        .where(
          and(
            eq(scheduledTests.id, p.data.id),
            eq(scheduledTests.teamId, req.team!.id),
            eq(scheduledTests.repoId, repo.id),
            eq(scheduledTests.enabled, true),
          ),
        )
        .returning({ id: scheduledTests.id });
      if (!row) return reply.code(404).send({ error: "not_found" });
      return { ok: true };
    },
  );
}
