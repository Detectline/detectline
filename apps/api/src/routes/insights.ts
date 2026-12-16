/**
 * Dashboard insights: 30-day stats, running tests, problems found and run details. All computed
 * from the selected team's runs only.
 *
 * Deliberately missing: a progress percentage (the agent doesn't know how many steps a test will take)
 * and problem severity (the agent doesn't measure it). Instead of making them up, the step and
 * "expected / seen" are shown.
 */
import type { FastifyInstance } from "fastify";
import { and, desc, eq, gte, inArray, lt, or, sql } from "drizzle-orm";
import type { RunEvent, StepResult } from "@detectline/shared";
import { runPerformance } from "../runs/perf";
import { db } from "../db/client";
import { knownBugs, repoSettings, runs } from "../db/schema";
import { runQueue } from "../queue";
import { fromOwnSite, requireTeam, requireTeamPermission } from "../teams/context";
import { z } from "zod";
import { bugOrigins, describeStep } from "../github/run-report";
import { diffChecks } from "../runs/bug-keys";

const DAY = 86_400_000;
const CHECKS = new Set(["assert_text", "check_amount"]);
const INTERNAL_ERROR_SUMMARY =
  "Detectline hit a problem on its side and couldn't finish this test. Your pull request was not the cause.";

/** Escapes added by describeStep for markdown; undone for the web since React escapes. */
const plain = (s: string) =>
  s.replace(/\\\|/g, "|").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/@​/g, "@");

const describe = (step: StepResult) => plain(describeStep(step));

/** A readable title from the worker's step error: the "Error: " prefix and the amount list are dropped. */
function issueText(detail: string): string {
  return detail
    .replace(/^(?:Hata|Error):\s*/, "")
    .split(" Amounts on the page")[0]!
    .trim()
    .slice(0, 240);
}

export interface Issue {
  runId: string;
  kind: "amount" | "text" | "reported";
  title: string;
  where: string; // step description or "Run summary"
  repoFullName: string | null;
  prNumber: number | null;
  at: string;
}

/** Problems in a failed run: failed checks, otherwise the run's summary. */
export function issuesOf(run: {
  id: string;
  steps: StepResult[] | null;
  summary: string | null;
  repoFullName: string | null;
  prNumber: number | null;
  finishedAt: Date | null;
  createdAt: Date;
}): Issue[] {
  const at = (run.finishedAt ?? run.createdAt).toISOString();
  const seen = new Set<string>();
  const out: Issue[] = [];
  for (const s of run.steps ?? []) {
    if (s.ok || !CHECKS.has(s.action)) continue;
    const where = describe(s);
    if (seen.has(where)) continue; // once if the same check repeated
    seen.add(where);
    out.push({
      runId: run.id,
      kind: s.action === "check_amount" ? "amount" : "text",
      title: issueText(s.detail),
      where,
      repoFullName: run.repoFullName,
      prNumber: run.prNumber,
      at,
    });
  }
  // A problem the agent reported that no check caught (e.g. checkout with an empty cart)
  if (out.length === 0 && run.summary) {
    out.push({
      runId: run.id,
      kind: "reported",
      title: run.summary.slice(0, 240),
      where: "Run summary",
      repoFullName: run.repoFullName,
      prNumber: run.prNumber,
      at,
    });
  }
  return out;
}

/** The last step of a running run (from the event the worker writes to BullMQ). */
async function liveStep(runId: string): Promise<{ index: number; label: string } | null> {
  const job = await runQueue.getJob(runId).catch(() => null);
  const ev = job?.progress as RunEvent | number | undefined;
  if (!ev || typeof ev !== "object") return null;
  if (ev.type === "step_started") {
    return { index: ev.index + 1, label: `${ev.action.replace(/_/g, " ")}…` };
  }
  return { index: ev.step.index + 1, label: describe(ev.step) };
}

/** The team's queued and running runs; running ones with their current step. */
async function activeRuns(teamId: string) {
  const rows = await db
    .select({
      id: runs.id,
      status: runs.status,
      repoFullName: runs.repoFullName,
      prNumber: runs.prNumber,
      flowName: runs.flowName,
      triggeredBy: runs.triggeredBy,
      createdAt: runs.createdAt,
      startedAt: runs.startedAt,
    })
    .from(runs)
    .where(and(eq(runs.teamId, teamId), inArray(runs.status, ["queued", "running"])))
    .orderBy(desc(runs.createdAt))
    .limit(10);
  return Promise.all(
    rows.map(async (r) => ({
      ...r,
      step: r.status === "running" ? await liveStep(r.id) : null,
    })),
  );
}

/** The project's issue tracker (github | linear | jira) or null. */
async function projectTracker(repoId: number): Promise<string | null> {
  const [s] = await db
    .select({ tracker: repoSettings.issueTracker })
    .from(repoSettings)
    .where(eq(repoSettings.repoId, repoId));
  return s?.tracker ?? null;
}

/**
 * The previous finished test of the same flow (same project or address, flow name and device): for
 * the "compare with the previous test" link on the test page.
 */
async function previousRunOf(run: typeof runs.$inferSelect): Promise<string | null> {
  const [prev] = await db
    .select({ id: runs.id })
    .from(runs)
    .where(
      and(
        eq(runs.teamId, run.teamId!),
        run.repoId ? eq(runs.repoId, run.repoId) : eq(runs.baseUrl, run.baseUrl),
        eq(runs.flowName, run.flowName),
        eq(runs.device, run.device),
        lt(runs.createdAt, run.createdAt),
        inArray(runs.status, ["passed", "failed"]),
      ),
    )
    .orderBy(desc(runs.createdAt))
    .limit(1);
  return prev?.id ?? null;
}

/** Run details (test page and comparison). */
async function runDetail(run: typeof runs.$inferSelect) {
  const steps = (run.steps ?? []).map((s) => ({
    index: s.index + 1,
    action: s.action,
    label: describe(s),
    ok: s.ok,
    // The raw text of an infrastructure error isn't shown; the failed step's error is. An unfinished
    // run's stopping step is the worker's explanation and equals the summary
    detail:
      s.action === "error"
        ? run.status === "incomplete"
          ? null
          : "Internal error"
        : s.action === "finish"
          ? null
          : s.ok
            ? null
            : issueText(s.detail),
    durationMs: s.durationMs ?? null,
    screenshot: s.screenshotKey ? s.screenshotKey.split("/")[1] : null,
  }));
  return {
    id: run.id,
    status: run.status,
    summary: run.status === "error" ? INTERNAL_ERROR_SUMMARY : run.summary,
    repoFullName: run.repoFullName,
    prNumber: run.prNumber,
    headSha: run.headSha,
    baseUrl: run.baseUrl,
    flowName: run.flowName,
    device: run.device,
    modelTier: run.modelTier,
    trigger: run.trigger,
    triggeredBy: run.triggeredBy,
    createdAt: run.createdAt,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    durationMs: run.durationMs,
    // What the test cost on the team's Anthropic key (null while running)
    costUsd: run.costUsd,
    estimateUsd: run.reservedUsd,
    issues: run.status === "failed" ? issuesOf(run) : [],
    steps,
    hasVideo: Boolean(run.videoKey),
    performance: await runPerformance(run.id),
    perfWarnings: run.perfWarnings ?? [],
    reproduction: run.status === "failed" ? (run.reproduction ?? null) : null,
    accessibility: run.accessibility ?? [],
    visualChanges: run.visualChanges ?? [],
    live: run.status === "running" ? await liveStep(run.id) : null,
    // The issue opened from this test and the project's issue tracker (for the Create issue button)
    issue:
      run.issueUrl && run.issueUrl !== "pending" ? { url: run.issueUrl, key: run.issueKey } : null,
    issueTracker: run.repoId ? await projectTracker(run.repoId) : null,
    // Details are deleted when the team's retention period runs out
    contentPurgedAt: run.contentPurgedAt,
  };
}

/** /me/overview (Overview page), /me/active (live runs), /me/runs/:id (run details). */
export async function insightRoutes(app: FastifyInstance) {
  app.get("/me/overview", { preHandler: requireTeam }, async (req) => {
    const teamId = req.team!.id;
    const now = Date.now();
    const since = new Date(now - 30 * DAY);
    const prevSince = new Date(now - 60 * DAY);

    // Counts are aggregated in the database. Previously every run from the last 60 days was fetched
    // with all columns (steps, accessibility…) and counted here: for a team running ~100 tests a day
    // one request took 0.26 s, and with 50 concurrent users the dashboard went up to 3-5 seconds.
    const cur = sql`${runs.createdAt} >= ${since}`;
    const [agg] = await db
      .select({
        runs: sql<number>`count(*) filter (where ${cur})::int`,
        runsPrev: sql<number>`count(*) filter (where not (${cur}))::int`,
        passed: sql<number>`count(*) filter (where ${cur} and ${runs.status} = 'passed')::int`,
        decided: sql<number>`count(*) filter (where ${cur} and ${runs.status} in ('passed', 'failed'))::int`,
        passedPrev: sql<number>`count(*) filter (where not (${cur}) and ${runs.status} = 'passed')::int`,
        decidedPrev: sql<number>`count(*) filter (where not (${cur}) and ${runs.status} in ('passed', 'failed'))::int`,
        avgDurationMs: sql<number | null>`avg(${runs.durationMs}) filter (where ${cur})`,
      })
      .from(runs)
      .where(and(eq(runs.teamId, teamId), gte(runs.createdAt, prevSince)));

    // For the problem count, only failed runs from the last 30 days, only the needed columns
    const issueCols = {
      id: runs.id,
      steps: runs.steps,
      summary: runs.summary,
      repoFullName: runs.repoFullName,
      prNumber: runs.prNumber,
      finishedAt: runs.finishedAt,
      createdAt: runs.createdAt,
    };
    const failedCur = await db
      .select(issueCols)
      .from(runs)
      .where(and(eq(runs.teamId, teamId), eq(runs.status, "failed"), gte(runs.createdAt, since)));
    const curIssues = failedCur.flatMap(issuesOf);

    // Latest problems found: not limited to 30 days, the last 10
    const failedRecent = await db
      .select(issueCols)
      .from(runs)
      .where(and(eq(runs.teamId, teamId), eq(runs.status, "failed")))
      .orderBy(desc(runs.createdAt))
      .limit(10);

    const rate = (passed: number, decided: number) => (decided ? passed / decided : null);
    return {
      stats: {
        runs: agg?.runs ?? 0,
        runsPrev: agg?.runsPrev ?? 0,
        bugs: curIssues.length,
        bugPullRequests: new Set(
          failedCur.filter((r) => issuesOf(r).length).map((r) => `${r.repoFullName}#${r.prNumber}`),
        ).size,
        passRate: rate(agg?.passed ?? 0, agg?.decided ?? 0),
        passRatePrev: rate(agg?.passedPrev ?? 0, agg?.decidedPrev ?? 0),
        avgDurationMs: agg?.avgDurationMs == null ? null : Math.round(Number(agg.avgDurationMs)),
      },
      active: await activeRuns(teamId),
      issues: failedRecent.flatMap(issuesOf).slice(0, 8),
    };
  });

  // The dashboard's "Active test runs" card refreshes this every few seconds
  app.get("/me/active", { preHandler: requireTeam }, async (req) => ({
    active: await activeRuns(req.team!.id),
  }));

  // Comparing two tests: a is the earlier (baseline), b the later
  app.get<{ Querystring: { a?: string; b?: string } }>(
    "/me/runs/compare",
    { preHandler: requireTeam },
    async (req, reply) => {
      const { a, b } = req.query;
      if (!a || !b || ![a, b].every((x) => /^[0-9a-f-]{36}$/i.test(x)))
        return reply.code(400).send({ error: "invalid" });
      const rows = await db
        .select()
        .from(runs)
        .where(and(inArray(runs.id, [a, b]), eq(runs.teamId, req.team!.id)));
      const ra = rows.find((r) => r.id === a);
      const rb = rows.find((r) => r.id === b);
      if (!ra || !rb) return reply.code(404).send({ error: "not_found" });
      return {
        a: await runDetail(ra),
        b: await runDetail(rb),
        checks: diffChecks(ra.steps ?? [], rb.steps ?? []),
      };
    },
  );

  // Run details
  app.get<{ Params: { id: string } }>(
    "/me/runs/:id",
    { preHandler: requireTeam },
    async (req, reply) => {
      if (!/^[0-9a-f-]{36}$/i.test(req.params.id))
        return reply.code(404).send({ error: "not_found" });
      const [run] = await db
        .select()
        .from(runs)
        .where(and(eq(runs.id, req.params.id), eq(runs.teamId, req.team!.id)));
      if (!run) return reply.code(404).send({ error: "not_found" });
      return { ...(await runDetail(run)), previousRunId: await previousRunOf(run) };
    },
  );

  // Problems found in the test, by problem memory (problem details in the app): first seen on this PR
  // (with suspect files), fixed and back again, or there before; how many times it was seen.
  // Listed if this test is where the problem was first or last seen.
  app.get<{ Params: { id: string } }>(
    "/me/runs/:id/bugs",
    { preHandler: requireTeam },
    async (req, reply) => {
      if (!/^[0-9a-f-]{36}$/i.test(req.params.id))
        return reply.code(404).send({ error: "not_found" });
      const [run] = await db
        .select()
        .from(runs)
        .where(and(eq(runs.id, req.params.id), eq(runs.teamId, req.team!.id)));
      if (!run) return reply.code(404).send({ error: "not_found" });
      if (!run.repoId) return { bugs: [] };
      const found = await db
        .select()
        .from(knownBugs)
        .where(
          and(
            eq(knownBugs.repoId, run.repoId),
            or(eq(knownBugs.lastRunId, run.id), eq(knownBugs.firstRunId, run.id)),
          ),
        )
        .orderBy(knownBugs.createdAt);
      const origins = await bugOrigins(run, found).catch(() => []);
      return {
        bugs: found.map((b) => {
          const o = origins.find((x) => x.page === b.page && x.target === b.target);
          return {
            id: b.id,
            description: b.description,
            target: b.target,
            page: b.page,
            status: b.status,
            kind: o?.kind ?? (b.firstRunId === run.id ? "new" : "known"),
            suspects: o?.suspects ?? [],
            occurrences: b.occurrences,
            regressions: b.regressions,
            prNumber: b.prNumber,
            seenInPrs: b.seenInPrs,
            inMain: b.inMain,
            firstSeenAt: b.createdAt.toISOString(),
            lastSeenAt: b.lastSeenAt.toISOString(),
            fixedAt: b.fixedAt?.toISOString() ?? null,
          };
        }),
      };
    },
  );
}
