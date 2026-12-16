/**
 * Requires a signed-in user. To protect an endpoint:
 *   app.get("/x", { preHandler: requireUser }, async (req) => { req.user ... })
 */
import type { FastifyReply, FastifyRequest } from "fastify";
import { fromNodeHeaders } from "better-auth/node";
import { auth, type Session } from "./auth";

declare module "fastify" {
  interface FastifyRequest {
    user?: Session["user"];
    /** The session itself (when it opened: the "fresh sign-in" check for sensitive actions) */
    authSession?: Session["session"];
  }
}

export async function requireUser(req: FastifyRequest, reply: FastifyReply) {
  const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
  if (!session) return reply.code(401).send({ error: "unauthorized" });
  req.user = session.user;
  req.authSession = session.session;
}
