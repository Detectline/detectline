/**
 * Approving tests in Detectline (the "Approve in Detectline" link in the Slack message):
 *
 *   GET  /me/approvals              the selected team's waiting approval requests
 *   GET  /me/approvals/:id          summary of an approval request (for team members)
 *   POST /me/approvals/:id/approve  approve: the same flow as the button on GitHub (github/decisions.ts)
 *
 * The approval is given with the person's linked GitHub account: write access to the repository,
 * the team's approval rule and monthly spending limits are checked as if approving from GitHub. It
 * can't be approved without a linked GitHub account (linked in Settings). If the team requires
 * two-step verification, that's checked too.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client";
import { approvals, githubInstallations, teamMembers, teams } from "../db/schema";
import { githubApp } from "../github/app";
import { decide } from "../github/decisions";
import { totalEstimate } from "../github/approvals";
import { requireUser } from "../require-user";
import { fromOwnSite, meetsTwoFactor, requireTeam } from "../teams/context";
import { githubOfUser } from "../teams/github-identity";

const IdParams = z.object({ id: z.string().uuid() });

/** The approval and the team it belongs to; null if the person isn't a member of that team. */
async function approvalFor(req: FastifyRequest, reply: FastifyReply) {
  const p = IdParams.safeParse(req.params);
  if (!p.success) {
    await reply.code(404).send({ error: "not_found" });
    return null;
  }
  const [row] = await db
    .select({
      approval: approvals,
      teamId: teams.id,
      teamName: teams.name,
      requireTwoFactor: teams.requireTwoFactor,
      role: teamMembers.role,
    })
    .from(approvals)
    .innerJoin(githubInstallations, eq(githubInstallations.id, approvals.installationId))
    .innerJoin(teams, eq(teams.id, githubInstallations.teamId))
    .innerJoin(
      teamMembers,
      and(eq(teamMembers.teamId, teams.id), eq(teamMembers.userId, req.user!.id)),
    )
    .where(eq(approvals.id, p.data.id));
  if (!row) {
    await reply.code(404).send({ error: "not_found" });
    return null;
  }
  return row;
}

function view(row: { approval: typeof approvals.$inferSelect; teamName: string }) {
  const a = row.approval;
  return {
    id: a.id,
    repo: a.repoFullName,
    prNumber: a.prNumber,
    prUrl: `https://github.com/${a.repoFullName}/pull/${a.prNumber}`,
    previewUrl: a.previewUrl,
    status: a.status,
    estimateUsd: totalEstimate(a),
    devices: a.devices,
    model: a.modelTier,
    decidedBy: a.decidedBy,
    decidedAt: a.decidedAt?.toISOString() ?? null,
    runId: a.runId,
    team: row.teamName,
  };
}

export async function approvalRoutes(app: FastifyInstance) {
  // Waiting approvals: in the selected team's GitHub installations, newest first (at most 50)
  app.get("/me/approvals", { preHandler: requireTeam }, async (req) => {
    const rows = await db
      .select({ approval: approvals })
      .from(approvals)
      .innerJoin(githubInstallations, eq(githubInstallations.id, approvals.installationId))
      .where(and(eq(githubInstallations.teamId, req.team!.id), eq(approvals.status, "pending")))
      .orderBy(desc(approvals.createdAt))
      .limit(50);
    const gh = await githubOfUser(req.user!.id);
    return {
      approvals: rows.map(({ approval: a }) => ({
        ...view({ approval: a, teamName: req.team!.name }),
        flowName: a.flowName,
        trigger: a.trigger,
        requestedBy: a.requestedBy,
        createdAt: a.createdAt.toISOString(),
      })),
      github: gh ? { login: gh.login } : null,
    };
  });

  app.get("/me/approvals/:id", { preHandler: requireUser }, async (req, reply) => {
    const row = await approvalFor(req, reply);
    if (!row) return;
    const gh = await githubOfUser(req.user!.id);
    return { ...view(row), github: gh ? { login: gh.login } : null };
  });

  app.post(
    "/me/approvals/:id/approve",
    { preHandler: requireUser, config: { rateLimit: { max: 20, timeWindow: "10 minutes" } } },
    async (req, reply) => {
      if (!fromOwnSite(req)) return reply.code(403).send({ error: "forbidden" });
      const row = await approvalFor(req, reply);
      if (!row) return;
      if (row.requireTwoFactor && !(await meetsTwoFactor(req.user!))) {
        return reply.code(403).send({ error: "two_factor_required" });
      }
      if (row.approval.status !== "pending") {
        return reply.code(409).send({ error: "not_pending", ...view(row) });
      }
      const gh = await githubOfUser(req.user!.id);
      if (!gh) return reply.code(409).send({ error: "github_not_linked" });
      if (!gh.login) return reply.code(409).send({ error: "github_login_unknown" });
      if (!githubApp) return reply.code(503).send({ error: "github_not_configured" });

      await decide(row.approval.id, "approve", { login: gh.login, id: gh.githubId }, req.log);

      const [after] = await db.select().from(approvals).where(eq(approvals.id, row.approval.id));
      const result = view({ ...row, approval: after ?? row.approval });
      // If it wasn't approved, the reason (permission, limit, no key) was posted on the PR on GitHub
      return result.status === "approved"
        ? { ok: true, ...result }
        : reply.code(409).send({ error: "not_approved", ...result });
    },
  );
}
