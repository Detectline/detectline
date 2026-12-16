/**
 * Team API keys (Team page → API keys):
 *
 *   GET    /me/team/api-keys       keys (name, prefix, last use; never the key itself)
 *   POST   /me/team/api-keys       new key (owner); the key is only returned in this response
 *                                  { name, scope?: full|read, repoId?, monthlyLimitUsd?, expiresInDays? }
 *   DELETE /me/team/api-keys/:id   revoke (owner); a revoked key stops working right away
 */
import type { FastifyInstance } from "fastify";
import { and, asc, count, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import { API_KEY_SCOPES, MAX_KEYS_PER_TEAM, generateKey, keySpentThisMonth } from "../api-keys";
import { db } from "../db/client";
import { requireStepUp } from "../teams/step-up";
import { apiKeys, githubRepos } from "../db/schema";
import { findTeamRepo } from "../runs/project-notes";
import { audit } from "../teams/audit";
import { fromOwnSite, requireTeam, requireTeamPermission } from "../teams/context";

export const KEY_EXPIRY_DAYS = [30, 90, 365] as const;
const CreateBody = z.object({
  name: z.string().trim().min(1).max(60),
  scope: z.enum(API_KEY_SCOPES).default("full"),
  repoId: z.number().int().positive().nullable().default(null),
  monthlyLimitUsd: z
    .number()
    .positive()
    .max(100_000)
    .transform((n) => Math.round(n * 100) / 100)
    .nullable()
    .default(null),
  expiresInDays: z
    .number()
    .refine((d) => (KEY_EXPIRY_DAYS as readonly number[]).includes(d))
    .nullable()
    .default(null),
});
const Params = z.object({ id: z.string().uuid() });

export async function apiKeyRoutes(app: FastifyInstance) {
  app.get("/me/team/api-keys", { preHandler: requireTeam }, async (req) => {
    const rows = await db
      .select({
        id: apiKeys.id,
        name: apiKeys.name,
        prefix: apiKeys.prefix,
        scope: apiKeys.scope,
        project: githubRepos.fullName,
        monthlyLimitUsd: apiKeys.monthlyLimitUsd,
        expiresAt: apiKeys.expiresAt,
        createdAt: apiKeys.createdAt,
        lastUsedAt: apiKeys.lastUsedAt,
      })
      .from(apiKeys)
      .leftJoin(githubRepos, eq(githubRepos.id, apiKeys.repoId))
      .where(and(eq(apiKeys.teamId, req.team!.id), isNull(apiKeys.revokedAt)))
      .orderBy(asc(apiKeys.createdAt));
    const now = Date.now();
    return {
      keys: await Promise.all(
        rows.map(async (r) => ({
          ...r,
          expired: r.expiresAt !== null && r.expiresAt.getTime() <= now,
          spentThisMonthUsd: await keySpentThisMonth(r.id),
        })),
      ),
    };
  });

  app.post(
    "/me/team/api-keys",
    {
      preHandler: requireTeamPermission("spending.manage"),
      config: { rateLimit: { max: 20, timeWindow: "15 minutes" } },
    },
    async (req, reply) => {
      if (!fromOwnSite(req)) return reply.code(403).send({ error: "forbidden" });
      const b = CreateBody.safeParse(req.body);
      if (!b.success) return reply.code(400).send({ error: "invalid_key" });
      if (b.data.repoId !== null && !(await findTeamRepo(req.team!.id, b.data.repoId)))
        return reply.code(400).send({ error: "invalid_project" });
      const [n] = await db
        .select({ n: count() })
        .from(apiKeys)
        .where(and(eq(apiKeys.teamId, req.team!.id), isNull(apiKeys.revokedAt)));
      if ((n?.n ?? 0) >= MAX_KEYS_PER_TEAM) return reply.code(409).send({ error: "limit" });
      // A key can spend the team's Anthropic credit: it can't be created even with a stolen session
      if (!(await requireStepUp(req, reply))) return;
      const { key, prefix, hash } = generateKey();
      const expiresAt = b.data.expiresInDays
        ? new Date(Date.now() + b.data.expiresInDays * 86_400_000)
        : null;
      const [row] = await db
        .insert(apiKeys)
        .values({
          teamId: req.team!.id,
          name: b.data.name,
          prefix,
          hash,
          scope: b.data.scope,
          repoId: b.data.repoId,
          monthlyLimitUsd: b.data.monthlyLimitUsd,
          expiresAt,
          createdBy: req.user!.id,
        })
        .returning({ id: apiKeys.id, createdAt: apiKeys.createdAt });
      await audit({
        teamId: req.team!.id,
        actor: req.user!,
        action: "api_key.created",
        target: b.data.name,
        details: {
          prefix,
          scope: b.data.scope,
          ...(b.data.repoId && { repoId: b.data.repoId }),
          ...(b.data.monthlyLimitUsd && { monthlyLimitUsd: b.data.monthlyLimitUsd }),
          ...(expiresAt && { expiresAt: expiresAt.toISOString() }),
        },
      });
      return reply
        .code(201)
        .send({ id: row!.id, name: b.data.name, prefix, key, expiresAt, scope: b.data.scope });
    },
  );

  app.delete(
    "/me/team/api-keys/:id",
    { preHandler: requireTeamPermission("spending.manage") },
    async (req, reply) => {
      if (!fromOwnSite(req)) return reply.code(403).send({ error: "forbidden" });
      const p = Params.safeParse(req.params);
      if (!p.success) return reply.code(404).send({ error: "not_found" });
      const [row] = await db
        .update(apiKeys)
        .set({ revokedAt: new Date() })
        .where(
          and(
            eq(apiKeys.id, p.data.id),
            eq(apiKeys.teamId, req.team!.id),
            isNull(apiKeys.revokedAt),
          ),
        )
        .returning({ name: apiKeys.name, prefix: apiKeys.prefix });
      if (!row) return reply.code(404).send({ error: "not_found" });
      await audit({
        teamId: req.team!.id,
        actor: req.user!,
        action: "api_key.revoked",
        target: row.name,
        details: { prefix: row.prefix },
      });
      return { ok: true };
    },
  );
}
