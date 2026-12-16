/**
 * Changing the password from Settings (current password not asked, confirmed with an emailed code):
 *   POST /me/password/code     emails a 6-digit code
 *   POST /me/password/verify   { code } returns a single-use grant key if correct
 *   POST /me/password          { grant, newPassword, revokeOtherSessions } writes the password
 * Details in password-change.ts.
 */
import type { FastifyInstance } from "fastify";
import { fromNodeHeaders } from "better-auth/node";
import { z } from "zod";
import { auth } from "../auth";
import {
  PASSWORD_MAX,
  sendPasswordCode,
  setPasswordWithGrant,
  verifyPasswordCode,
} from "../password-change";
import { requireUser } from "../require-user";
import { fromOwnSite } from "../teams/context";

const VerifyBody = z.object({ code: z.string().trim().max(20) });
const SetBody = z.object({
  grant: z.string().max(200),
  newPassword: z.string().max(PASSWORD_MAX + 1),
  revokeOtherSessions: z.boolean().optional(),
});

export async function passwordRoutes(app: FastifyInstance) {
  app.post(
    "/me/password/code",
    { preHandler: requireUser, config: { rateLimit: { max: 10, timeWindow: "15 minutes" } } },
    async (req, reply) => {
      if (!fromOwnSite(req)) return reply.code(403).send({ error: "forbidden" });
      const r = await sendPasswordCode(req.user!.id);
      if (r === "wait") return reply.code(429).send({ error: "wait" });
      if (r !== "sent") return reply.code(401).send({ error: "unauthorized" });
      return { ok: true, email: req.user!.email };
    },
  );

  app.post(
    "/me/password/verify",
    { preHandler: requireUser, config: { rateLimit: { max: 20, timeWindow: "15 minutes" } } },
    async (req, reply) => {
      if (!fromOwnSite(req)) return reply.code(403).send({ error: "forbidden" });
      const parsed = VerifyBody.safeParse(req.body);
      if (!parsed.success) return reply.code(400).send({ error: "wrong" });
      const r = await verifyPasswordCode(req.user!.id, parsed.data.code);
      if (!r.ok) return reply.code(400).send({ error: r.error });
      return { grant: r.grant };
    },
  );

  app.post(
    "/me/password",
    { config: { rateLimit: { max: 10, timeWindow: "15 minutes" } } },
    async (req, reply) => {
      if (!fromOwnSite(req)) return reply.code(403).send({ error: "forbidden" });
      const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
      if (!session) return reply.code(401).send({ error: "unauthorized" });
      const parsed = SetBody.safeParse(req.body);
      if (!parsed.success) return reply.code(400).send({ error: "bad_grant" });
      const r = await setPasswordWithGrant({
        userId: session.user.id,
        sessionToken: session.session.token,
        grant: parsed.data.grant,
        newPassword: parsed.data.newPassword,
        revokeOthers: parsed.data.revokeOtherSessions === true,
      });
      if (!r.ok) return reply.code(400).send({ error: r.error });
      return r;
    },
  );
}
