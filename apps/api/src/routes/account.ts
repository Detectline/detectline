/**
 * Dashboard data for the selected team: usage this month, onboarding steps, recent tests and
 * the summary charts. Every member of the team sees these; limits are the owner's
 * (teams/roles.ts).
 */
import type { FastifyInstance } from "fastify";
import { and, desc, eq, gte, ne } from "drizzle-orm";
import { db } from "../db/client";
import { githubInstallations, runs, teams } from "../db/schema";
import { fromOwnSite, requireTeam, requireTeamPermission } from "../teams/context";
import { audit } from "../teams/audit";
import { hasModelKey } from "../teams/model-key";
import { teamSpentThisMonth } from "../teams/spend-limits";
import { z } from "zod";

const MonthlyLimitBody = z.object({
  monthlyLimitUsd: z
    .number()
    .positive()
    .max(1_000_000)
    .transform((n) => Math.round(n * 100) / 100)
    .nullable(),
});

/** /me/usage, /me/team/monthly-limit, /me/onboarding, /me/runs, /me/summary */
export async function accountRoutes(app: FastifyInstance) {
  // Light endpoint for the header and banners: this month's API cost, the limit, key and block state
  app.get("/me/usage", { preHandler: requireTeam }, async (req) => {
    const teamId = req.team!.id;
    const [[team], spentThisMonthUsd, modelKey] = await Promise.all([
      db
        .select({ monthlyLimitUsd: teams.monthlyLimitUsd, runsBlockedAt: teams.runsBlockedAt })
        .from(teams)
        .where(eq(teams.id, teamId)),
      teamSpentThisMonth(teamId),
      hasModelKey(teamId),
    ]);
    return {
      // The team's monthly limit (null: none) and what tests started this month cost
      monthlyLimitUsd: team?.monthlyLimitUsd ?? null,
      spentThisMonthUsd,
      // Whether tests can run: the team has added an Anthropic key
      modelKey,
      // Tests paused by an admin (teams/run-block.ts): banner on the dashboard
      runsBlocked: Boolean(team?.runsBlockedAt),
    };
  });

  // The team's monthly spending limit (owner). null removes it.
  app.patch(
    "/me/team/monthly-limit",
    { preHandler: requireTeamPermission("spending.manage") },
    async (req, reply) => {
      if (!fromOwnSite(req)) return reply.code(403).send({ error: "forbidden" });
      const { monthlyLimitUsd } = MonthlyLimitBody.parse(req.body);
      await db
        .update(teams)
        .set({ monthlyLimitUsd, updatedAt: new Date() })
        .where(eq(teams.id, req.team!.id));
      await audit({
        teamId: req.team!.id,
        actor: req.user!,
        action: "team_limit.changed",
        details: { monthlyLimitUsd },
      });
      return { ok: true, monthlyLimitUsd };
    },
  );

  // Getting-started steps (Overview): Anthropic key, GitHub connected, first test
  app.get("/me/onboarding", { preHandler: requireTeam }, async (req) => {
    const teamId = req.team!.id;
    const [[inst], [run], modelKey] = await Promise.all([
      db
        .select({ id: githubInstallations.id })
        .from(githubInstallations)
        .where(eq(githubInstallations.teamId, teamId))
        .limit(1),
      // The demo store test doesn't count as the first real test
      db
        .select({ id: runs.id })
        .from(runs)
        .where(and(eq(runs.teamId, teamId), ne(runs.trigger, "demo")))
        .limit(1),
      hasModelKey(teamId),
    ]);
    return {
      modelKey,
      githubConnected: Boolean(inst),
      firstRun: Boolean(run),
    };
  });

  // Dashboard: the team's recent tests (for GitHub tests, the team the installation belongs to)
  app.get("/me/runs", { preHandler: requireTeam }, async (req) => {
    const rows = await db
      .select({
        id: runs.id,
        status: runs.status,
        trigger: runs.trigger,
        triggeredBy: runs.triggeredBy,
        repoFullName: runs.repoFullName,
        prNumber: runs.prNumber,
        headSha: runs.headSha,
        flowName: runs.flowName,
        device: runs.device,
        modelTier: runs.modelTier,
        costUsd: runs.costUsd,
        steps: runs.steps,
        createdAt: runs.createdAt,
        finishedAt: runs.finishedAt,
      })
      .from(runs)
      .where(eq(runs.teamId, req.team!.id))
      .orderBy(desc(runs.createdAt))
      .limit(100);
    // The steps themselves aren't sent, only how many there were
    return {
      runs: rows.map(({ steps, ...r }) => ({ ...r, stepCount: steps?.length ?? 0 })),
    };
  });

  /**
   * Dashboard summary: daily API cost for the last 90 days and test counts for the last 30.
   * Days end at midnight Istanbul time.
   */
  app.get("/me/summary", { preHandler: requireTeam }, async (req) => {
    const teamId = req.team!.id;
    const DAYS = 90;
    const dayKey = (d: Date) =>
      new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Istanbul" }).format(d);
    const r2 = (n: number) => Math.round(n * 100) / 100;

    const days: string[] = [];
    for (let i = DAYS - 1; i >= 0; i--) days.push(dayKey(new Date(Date.now() - i * 86_400_000)));

    const since = new Date(Date.now() - (DAYS + 1) * 86_400_000);
    const recent = await db
      .select({ status: runs.status, cost: runs.costUsd, at: runs.createdAt })
      .from(runs)
      .where(and(eq(runs.teamId, teamId), gte(runs.createdAt, since)));
    const costByDay = new Map<string, number>();
    const perDay = new Map<string, { runs: number; passed: number; failed: number }>();
    for (const r of recent) {
      const k = dayKey(r.at);
      costByDay.set(k, (costByDay.get(k) ?? 0) + (r.cost ?? 0));
      const d = perDay.get(k) ?? { runs: 0, passed: 0, failed: 0 };
      d.runs += 1;
      if (r.status === "passed") d.passed += 1;
      if (r.status === "failed") d.failed += 1;
      perDay.set(k, d);
    }
    const series = days.map((date) => ({ date, costUsd: r2(costByDay.get(date) ?? 0) }));
    const last30Days = new Set(days.slice(-30));
    const last30 = recent.filter((r) => last30Days.has(dayKey(r.at)));
    // Daily test counts for the last 30 days (charts in the app)
    const daily = days.slice(-30).map((date) => ({
      date,
      ...(perDay.get(date) ?? { runs: 0, passed: 0, failed: 0 }),
    }));
    return {
      series,
      last30: {
        runs: last30.length,
        failed: last30.filter((r) => r.status === "failed").length,
        passed: last30.filter((r) => r.status === "passed").length,
        spentUsd: r2(last30.reduce((sum, r) => sum + (r.cost ?? 0), 0)),
      },
      daily,
    };
  });
}
