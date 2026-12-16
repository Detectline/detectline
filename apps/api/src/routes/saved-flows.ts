/**
 * Saved flows (runs/saved-flows.ts):
 *
 *   GET    /me/projects/:repoId/flows        flows (any team member)
 *   POST   /me/projects/:repoId/flows        new flow { name, instructions }     owner, moderator
 *   PATCH  /me/projects/:repoId/flows/:id    edit { name?, instructions? }       owner, moderator
 *   DELETE /me/projects/:repoId/flows/:id    delete                              owner, moderator
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { and, count, eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client";
import { savedFlows } from "../db/schema";
import { findTeamRepo } from "../runs/project-notes";
import { FLOW_NAME_RE, MAX_FLOWS_PER_REPO, listFlows, nameKey } from "../runs/saved-flows";
import { fromOwnSite, requireTeam, requireTeamPermission } from "../teams/context";

const Params = z.object({ repoId: z.coerce.number().int().positive() });
const IdParams = Params.extend({ id: z.string().uuid() });
const Name = z
  .string()
  .trim()
  .transform((v) => v.replace(/\s+/g, " "))
  .pipe(z.string().regex(FLOW_NAME_RE));
const Instructions = z.string().trim().min(10).max(2000);
const Body = z.object({ name: Name, instructions: Instructions });
const Patch = z.object({ name: Name.optional(), instructions: Instructions.optional() });

const view = (f: typeof savedFlows.$inferSelect) => ({
  id: f.id,
  name: f.name,
  instructions: f.instructions,
  updatedAt: f.updatedAt,
});

async function repoOf(req: FastifyRequest, reply: FastifyReply) {
  const p = Params.safeParse(req.params);
  const repo = p.success ? await findTeamRepo(req.team!.id, p.data.repoId) : null;
  if (!repo) {
    reply.code(404).send({ error: "not_found" });
    return null;
  }
  return repo;
}

// Postgres's "unique" error; drizzle may wrap it in cause
const isUnique = (err: unknown) => {
  const e = err as { code?: string; cause?: { code?: string } };
  return e.code === "23505" || e.cause?.code === "23505";
};

export async function savedFlowRoutes(app: FastifyInstance) {
  app.get("/me/projects/:repoId/flows", { preHandler: requireTeam }, async (req, reply) => {
    const repo = await repoOf(req, reply);
    if (!repo) return;
    return { flows: (await listFlows(repo.id)).map(view) };
  });

  app.post(
    "/me/projects/:repoId/flows",
    { preHandler: requireTeamPermission("project.settings") },
    async (req, reply) => {
      if (!fromOwnSite(req)) return reply.code(403).send({ error: "forbidden" });
      const repo = await repoOf(req, reply);
      if (!repo) return;
      const b = Body.safeParse(req.body);
      if (!b.success) return reply.code(400).send({ error: "invalid" });
      const [n] = await db
        .select({ n: count() })
        .from(savedFlows)
        .where(eq(savedFlows.repoId, repo.id));
      if ((n?.n ?? 0) >= MAX_FLOWS_PER_REPO) return reply.code(409).send({ error: "too_many" });
      try {
        const [f] = await db
          .insert(savedFlows)
          .values({
            repoId: repo.id,
            name: b.data.name,
            nameKey: nameKey(b.data.name),
            instructions: b.data.instructions,
            createdBy: req.user!.id,
          })
          .returning();
        return reply.code(201).send({ flow: view(f!) });
      } catch (err) {
        if (isUnique(err)) return reply.code(409).send({ error: "duplicate" });
        throw err;
      }
    },
  );

  app.patch(
    "/me/projects/:repoId/flows/:id",
    { preHandler: requireTeamPermission("project.settings") },
    async (req, reply) => {
      if (!fromOwnSite(req)) return reply.code(403).send({ error: "forbidden" });
      const repo = await repoOf(req, reply);
      if (!repo) return;
      const p = IdParams.safeParse(req.params);
      const b = Patch.safeParse(req.body);
      if (!p.success) return reply.code(404).send({ error: "not_found" });
      if (!b.success) return reply.code(400).send({ error: "invalid" });
      try {
        const [f] = await db
          .update(savedFlows)
          .set({
            ...(b.data.name && { name: b.data.name, nameKey: nameKey(b.data.name) }),
            ...(b.data.instructions && { instructions: b.data.instructions }),
            updatedAt: new Date(),
          })
          .where(and(eq(savedFlows.id, p.data.id), eq(savedFlows.repoId, repo.id)))
          .returning();
        if (!f) return reply.code(404).send({ error: "not_found" });
        return { flow: view(f) };
      } catch (err) {
        if (isUnique(err)) return reply.code(409).send({ error: "duplicate" });
        throw err;
      }
    },
  );

  app.delete(
    "/me/projects/:repoId/flows/:id",
    { preHandler: requireTeamPermission("project.settings") },
    async (req, reply) => {
      if (!fromOwnSite(req)) return reply.code(403).send({ error: "forbidden" });
      const repo = await repoOf(req, reply);
      if (!repo) return;
      const p = IdParams.safeParse(req.params);
      if (!p.success) return reply.code(404).send({ error: "not_found" });
      const [f] = await db
        .delete(savedFlows)
        .where(and(eq(savedFlows.id, p.data.id), eq(savedFlows.repoId, repo.id)))
        .returning({ id: savedFlows.id });
      if (!f) return reply.code(404).send({ error: "not_found" });
      return { ok: true };
    },
  );
}
