/**
 * Public API (v1): used by the CLI, CI and the MCP server. Requires a team API key
 * ("Authorization: Bearer dl_…", api-keys.ts). The website forwards these paths under /api/v1.
 *
 *   GET  /v1/projects          the team's projects (GitHub repositories)
 *   POST /v1/runs              start a test { project, url, flow? | instructions?, name?, device? }
 *   GET  /v1/flows?project=    the project's saved flows
 *   GET  /v1/runs/:id          the test's status and result (problems found once finished)
 *
 * Tests don't wait for approval; they run on the team's Anthropic key and count toward its monthly limit (runs/api-runs.ts).
 */
import { clientIp } from "../client-ip";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { and, asc, eq } from "drizzle-orm";
import { z } from "zod";
import { RunDevice } from "@detectline/shared";
import { requireApiKey, type ApiKeyContext } from "../api-keys";
import { db } from "../db/client";
import { githubInstallations, githubRepos, runs } from "../db/schema";
import { env } from "../env";
import { startApiRun } from "../runs/api-runs";
import { findFlow, listFlows } from "../runs/saved-flows";
import { issuesOf } from "./insights";
import { RUNS_BLOCKED_TEXT } from "../teams/run-block";

export const DEFAULT_API_INSTRUCTIONS =
  "Open the site and check that its main pages and flows work: navigation, forms and anything a customer would use.";

export const RunBody = z.object({
  project: z
    .string()
    .trim()
    .regex(/^[\w.-]+\/[\w.-]+$/, "owner/repo"),
  url: z
    .string()
    .trim()
    .max(2000)
    .url()
    .refine((u) => u.startsWith("https://"), "https"),
  instructions: z.string().trim().min(10).max(2000).optional(),
  // Name of the project's saved flow; if given, the instructions and name come from it
  flow: z.string().trim().min(1).max(40).optional(),
  name: z.string().trim().min(1).max(120).optional(),
  device: RunDevice.optional(),
});

export const ERROR_TEXT = {
  url_not_allowed: "The URL must be a public https address.",
  no_model_key:
    "The team has no Anthropic API key. Add one on the Usage page in Detectline to run tests.",
  monthly_limit: "This test would go over the team's monthly spending limit.",
  key_limit: "This test would go over this API key's monthly spending limit.",
  member_limit: "This test would go over your monthly spending limit in this team.",
  runs_blocked: RUNS_BLOCKED_TEXT,
} as const;

/** The test as exposed externally (v1 and MCP). */
export function view(run: typeof runs.$inferSelect) {
  const done = ["passed", "failed", "error", "incomplete", "cancelled"].includes(run.status);
  return {
    id: run.id,
    status: run.status,
    done,
    project: run.repoFullName,
    url: run.baseUrl,
    name: run.flowName,
    device: run.device,
    summary: run.status === "error" ? "Detectline couldn't finish this test." : run.summary,
    problems:
      run.status === "failed"
        ? issuesOf(run).map((i) => ({ kind: i.kind, what: i.title, where: i.where }))
        : [],
    // Anthropic API cost on the team's key (null until the test finishes)
    costUsd: run.costUsd,
    estimateUsd: run.reservedUsd,
    createdAt: run.createdAt,
    finishedAt: run.finishedAt,
    detailsUrl: `${env.webOrigin}/dashboard/runs/${run.id}`,
    reproUrl: run.status === "failed" ? `${env.webOrigin}/api/runs/${run.id}/repro.spec.ts` : null,
  };
}

/** Projects the key can see: the team's projects, or only one if the key is tied to a single project. */
export async function teamProjects(key: Pick<ApiKeyContext, "teamId" | "repoId">) {
  const rows = await db
    .select({ id: githubRepos.id, fullName: githubRepos.fullName })
    .from(githubRepos)
    .innerJoin(githubInstallations, eq(githubInstallations.id, githubRepos.installationId))
    .where(
      and(
        eq(githubInstallations.teamId, key.teamId),
        key.repoId === null ? undefined : eq(githubRepos.id, key.repoId),
      ),
    )
    .orderBy(asc(githubRepos.fullName));
  return rows.map((r) => ({ id: r.id, name: r.fullName }));
}

/** The named project the key can see; null if none. */
export async function teamProject(key: Pick<ApiKeyContext, "teamId" | "repoId">, fullName: string) {
  const [repo] = await db
    .select({ id: githubRepos.id, fullName: githubRepos.fullName })
    .from(githubRepos)
    .innerJoin(githubInstallations, eq(githubInstallations.id, githubRepos.installationId))
    .where(
      and(
        eq(githubInstallations.teamId, key.teamId),
        eq(githubRepos.fullName, fullName),
        key.repoId === null ? undefined : eq(githubRepos.id, key.repoId),
      ),
    );
  return repo ?? null;
}

/** The test the key can see; null otherwise (another team's or another project's). */
export async function teamRun(key: Pick<ApiKeyContext, "teamId" | "repoId">, id: string) {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const [run] = await db
    .select()
    .from(runs)
    .where(
      and(
        eq(runs.id, id),
        eq(runs.teamId, key.teamId),
        key.repoId === null ? undefined : eq(runs.repoId, key.repoId),
      ),
    );
  return run ?? null;
}

export async function v1Routes(app: FastifyInstance) {
  const limited = (max: number) => ({
    preHandler: requireApiKey,
    config: {
      rateLimit: {
        max,
        timeWindow: "1 minute",
        hook: "preHandler" as const,
        keyGenerator: (req: FastifyRequest) => `v1:${req.apiKey?.id ?? clientIp(req)}`,
      },
    },
  });

  app.get("/v1/projects", limited(60), async (req) => ({
    projects: await teamProjects(req.apiKey!),
  }));

  app.post("/v1/runs", limited(20), async (req, reply) => {
    if (req.apiKey!.scope !== "full") {
      return reply.code(403).send({
        error: "read_only_key",
        message:
          "This API key can only read results. Create a key with full access to start tests.",
      });
    }
    const b = RunBody.safeParse(req.body);
    if (!b.success) {
      return reply.code(400).send({
        error: "invalid_request",
        issues: b.error.issues.map((i) => ({ field: i.path.join("."), message: i.message })),
      });
    }
    const repo = await teamProject(req.apiKey!, b.data.project);
    if (!repo) {
      return reply.code(404).send({
        error: "project_not_found",
        message: `No project named ${b.data.project} in this team. List them with GET /v1/projects.`,
      });
    }
    const flow = b.data.flow ? await findFlow(repo.id, b.data.flow) : null;
    if (b.data.flow && !flow) {
      return reply.code(404).send({
        error: "flow_not_found",
        message: `No saved flow named "${b.data.flow}" in ${repo.fullName}. List them with GET /v1/flows?project=${repo.fullName}.`,
      });
    }
    const result = await startApiRun({
      teamId: req.apiKey!.teamId,
      repoId: repo.id,
      repoFullName: repo.fullName,
      url: b.data.url,
      name: b.data.name ?? flow?.name ?? "API test",
      instructions: flow
        ? b.data.instructions
          ? `${flow.instructions}\n\nAlso: ${b.data.instructions}`.slice(0, 2000)
          : flow.instructions
        : (b.data.instructions ?? DEFAULT_API_INSTRUCTIONS),
      device: b.data.device ?? "desktop",
      triggeredBy: `api: ${req.apiKey!.name}`,
      apiKeyId: req.apiKey!.id,
      keyLimitUsd: req.apiKey!.monthlyLimitUsd,
    });
    if (!result.ok) {
      const code =
        result.error === "url_not_allowed"
          ? 400
          : result.error === "runs_blocked"
            ? 403
            : result.error === "no_model_key"
              ? 409
              : 402;
      return reply.code(code).send({ error: result.error, message: ERROR_TEXT[result.error] });
    }
    const [run] = await db.select().from(runs).where(eq(runs.id, result.runId));
    return reply.code(201).send({ ...view(run!), estimateUsd: result.estimateUsd });
  });

  app.get<{ Querystring: { project?: string } }>("/v1/flows", limited(60), async (req, reply) => {
    const repo = req.query.project ? await teamProject(req.apiKey!, req.query.project) : null;
    if (!repo) return reply.code(404).send({ error: "project_not_found" });
    return {
      flows: (await listFlows(repo.id)).map((f) => ({
        name: f.name,
        instructions: f.instructions,
      })),
    };
  });

  app.get<{ Params: { id: string } }>("/v1/runs/:id", limited(120), async (req, reply) => {
    const run = await teamRun(req.apiKey!, req.params.id);
    if (!run) return reply.code(404).send({ error: "not_found" });
    return view(run);
  });
}
