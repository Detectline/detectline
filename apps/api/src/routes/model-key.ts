/**
 * The team's Anthropic API key (teams/model-key.ts):
 *   GET    /me/team/model-key   whether a key is set, its hint, and whether the server has a fallback
 *   PUT    /me/team/model-key   { key } checks the key with Anthropic and saves it (owner)
 *   DELETE /me/team/model-key   removes it (owner)
 * The key itself is never sent back to the browser.
 */
import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client";
import { teams } from "../db/schema";
import { encryptSecret, secretsEnabled } from "../secrets";
import { audit } from "../teams/audit";
import { fromOwnSite, requireTeam, requireTeamPermission } from "../teams/context";
import { ANTHROPIC_KEY_RE, checkModelKey, keyHint, modelKeyContext } from "../teams/model-key";
import { can, allowedInPersonal } from "../teams/roles";

const KeyBody = z.object({ key: z.string().trim().max(300) });

export async function modelKeyRoutes(app: FastifyInstance) {
  app.get("/me/team/model-key", { preHandler: requireTeam }, async (req) => {
    const team = req.team!;
    const [row] = await db
      .select({ hint: teams.anthropicKeyHint, setAt: teams.anthropicKeySetAt })
      .from(teams)
      .where(eq(teams.id, team.id));
    return {
      hasKey: Boolean(row?.hint),
      hint: row?.hint ?? null,
      setAt: row?.setAt ?? null,
      canEdit:
        (team.personal ? allowedInPersonal("model.key") : true) && can(team.role, "model.key"),
      secretsEnabled: secretsEnabled(),
    };
  });

  app.put(
    "/me/team/model-key",
    {
      preHandler: [requireTeam, requireTeamPermission("model.key")],
      config: { rateLimit: { max: 10, timeWindow: "10 minutes" } },
    },
    async (req, reply) => {
      if (!fromOwnSite(req)) return reply.code(403).send({ error: "forbidden" });
      if (!secretsEnabled()) return reply.code(503).send({ error: "secrets_disabled" });
      const body = KeyBody.safeParse(req.body);
      if (!body.success || !ANTHROPIC_KEY_RE.test(body.data.key)) {
        return reply.code(400).send({ error: "invalid_format" });
      }
      const key = body.data.key;
      const check = await checkModelKey(key);
      if (check === "invalid") return reply.code(400).send({ error: "invalid_key" });
      if (check === "unreachable") return reply.code(502).send({ error: "anthropic_unreachable" });
      const team = req.team!;
      const hint = keyHint(key);
      await db
        .update(teams)
        .set({
          anthropicKeyEnc: encryptSecret(key, modelKeyContext(team.id)),
          anthropicKeyHint: hint,
          anthropicKeySetAt: new Date(),
        })
        .where(eq(teams.id, team.id));
      await audit({
        teamId: team.id,
        actor: req.user!,
        action: "model_key.set",
        details: { hint },
      });
      return { ok: true, hint };
    },
  );

  app.delete(
    "/me/team/model-key",
    { preHandler: [requireTeam, requireTeamPermission("model.key")] },
    async (req, reply) => {
      if (!fromOwnSite(req)) return reply.code(403).send({ error: "forbidden" });
      const team = req.team!;
      await db
        .update(teams)
        .set({ anthropicKeyEnc: null, anthropicKeyHint: null, anthropicKeySetAt: null })
        .where(eq(teams.id, team.id));
      await audit({ teamId: team.id, actor: req.user!, action: "model_key.removed" });
      return { ok: true };
    },
  );
}
