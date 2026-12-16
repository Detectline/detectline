/**
 * Account deletion:
 *   GET  /me/account/deletion   what blocks deletion and the empty teams that will be deleted
 *   POST /me/account/delete     { confirmEmail, password?, code? } deletes the account
 *
 * Confirmation: the account's email is typed; accounts with a password also need the password, and
 * with two-step verification on, a code too (from the app or by email: /me/step-up/code). It's asked
 * on every deletion even if a code was entered at sign-in: an open or stolen session can't delete the
 * account. Accounts without password or 2FA (GitHub-only sign-in) have nothing to ask: signing in to
 * GitHub again is required, i.e. the session must have opened in the last 5 minutes (the web redoes
 * the GitHub sign-in with "Confirm with GitHub" and deletes with the new session on return).
 * Details in teams/account-deletion.ts.
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { and, eq } from "drizzle-orm";
import { fromNodeHeaders } from "better-auth/node";
import { z } from "zod";
import { auth } from "../auth";
import { db } from "../db/client";
import { account } from "../db/auth-schema";
import { requireUser } from "../require-user";
import { deleteAccount, deletionPlan } from "../teams/account-deletion";
import { fromOwnSite, setTeamCookie } from "../teams/context";
import { stepUpFor, verifyStepUp } from "../teams/step-up";

const DeleteBody = z.object({
  confirmEmail: z.string().trim().max(320),
  password: z.string().max(200).optional(),
  code: z.string().max(20).optional(),
});

/** Time left to delete after signing in to GitHub again */
const REAUTH_WINDOW_MS = 5 * 60_000;

async function hasGithub(userId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: account.id })
    .from(account)
    .where(and(eq(account.userId, userId), eq(account.providerId, "github")))
    .limit(1);
  return Boolean(row);
}

/** Whether the session opened in the last few minutes (signed in to GitHub again) */
function freshSession(req: FastifyRequest): boolean {
  const created = req.authSession?.createdAt;
  return created ? Date.now() - new Date(created).getTime() < REAUTH_WINDOW_MS : false;
}

/** Which code is required with two-step verification on (app or email), otherwise null. */
async function twoFactorFor(userId: string): Promise<"code" | "email" | null> {
  const need = await stepUpFor(userId);
  return need === "code" || need === "email" ? need : null;
}

async function hasPassword(userId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: account.id })
    .from(account)
    .where(and(eq(account.userId, userId), eq(account.providerId, "credential")))
    .limit(1);
  return Boolean(row);
}

export async function accountDeletionRoutes(app: FastifyInstance) {
  app.get("/me/account/deletion", { preHandler: requireUser }, async (req) => {
    const [plan, password, twoFactor, github] = await Promise.all([
      deletionPlan(req.user!.id),
      hasPassword(req.user!.id),
      twoFactorFor(req.user!.id),
      hasGithub(req.user!.id),
    ]);
    // Without password and 2FA identity is proven by signing in to GitHub again
    const reauth = !password && !twoFactor && github ? "github" : null;
    return {
      ...plan,
      hasPassword: password,
      twoFactor,
      reauth,
      reauthDone: reauth ? freshSession(req) : false,
    };
  });

  app.post(
    "/me/account/delete",
    {
      preHandler: requireUser,
      config: { rateLimit: { max: 10, timeWindow: "15 minutes" } },
    },
    async (req, reply) => {
      if (!fromOwnSite(req)) return reply.code(403).send({ error: "forbidden" });
      const me = req.user!;
      const body = DeleteBody.parse(req.body);
      const [password, twoFactor] = await Promise.all([hasPassword(me.id), twoFactorFor(me.id)]);
      if (body.confirmEmail.toLowerCase() !== me.email.toLowerCase()) {
        return reply.code(400).send({ error: "email_mismatch" });
      }
      if (password) {
        if (!body.password) return reply.code(400).send({ error: "password_required" });
        const ok = await auth.api
          .verifyPassword({
            body: { password: body.password },
            headers: fromNodeHeaders(req.headers),
          })
          .then(() => true)
          .catch(() => false);
        if (!ok) return reply.code(400).send({ error: "wrong_password" });
      }
      // With 2FA on a code is required in addition to the password (entering it at sign-in isn't enough)
      if (twoFactor) {
        const check = await verifyStepUp(req, { code: body.code });
        if (!check.ok) return reply.code(400).send({ error: check.error });
      }
      // No password or code to ask: GitHub must have been signed in to again just now
      if (!password && !twoFactor && (await hasGithub(me.id)) && !freshSession(req)) {
        return reply.code(400).send({ error: "reauth_required" });
      }
      const { blockers } = await deleteAccount(me.id);
      if (blockers.length) return reply.code(409).send({ error: "blocked", blockers });

      // Sessions were deleted with the user; clear the browser's cookies too
      setTeamCookie(reply, null);
      for (const name of ["better-auth.session_token", "__Secure-better-auth.session_token"]) {
        reply.header(
          "set-cookie",
          `${name}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${name.startsWith("__Secure") ? "; Secure" : ""}`,
        );
      }
      return { ok: true };
    },
  );
}
