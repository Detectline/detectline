/**
 * Detectline MCP server: clients like Claude Code, Claude Desktop and Cursor connect to Detectline,
 * start tests and read results. A remote server (Streamable HTTP), stateless: each request builds its
 * own server and returns JSON. Identity is a team API key (api-keys.ts):
 *
 *   claude mcp add --transport http detectline https://<your-domain>/api/mcp \
 *     --header "Authorization: Bearer dl_…"
 *
 *   POST /mcp     MCP requests (the website forwards /api/mcp here)
 *   GET, DELETE   405: a stateless server has no notification stream or sessions
 *
 * Tools go through the same path as the v1 API (routes/v1.ts): the project must be the team's, the
 * address public https, the Anthropic key and monthly limits checked under the same lock as the hold.
 */
import { clientIp } from "../client-ip";
import type { FastifyInstance } from "fastify";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { MOBILE_DEVICES } from "@detectline/shared";
import { requireApiKey, type ApiKeyContext } from "../api-keys";
import { startApiRun } from "../runs/api-runs";
import { findFlow, listFlows } from "../runs/saved-flows";
import {
  DEFAULT_API_INSTRUCTIONS,
  ERROR_TEXT,
  teamProject,
  teamProjects,
  teamRun,
  view,
} from "./v1";

const MAX_WAIT_S = 55;
const POLL_MS = 3_000;

type RunView = ReturnType<typeof view>;

const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
const failure = (t: string) => ({ ...text(t), isError: true });

/** The result text sent to the model: status, summary, problems, links. */
export function resultText(r: RunView): string {
  if (!r.done) {
    return [
      `Test ${r.id} is ${r.status} (${r.name} on ${r.url}).`,
      "Tests usually take a few minutes. Call get_test_result again with this run_id.",
      `Details: ${r.detailsUrl}`,
    ].join("\n");
  }
  const head = {
    passed: "PASSED: Detectline found no problems.",
    failed: "FAILED: Detectline found problems.",
    error: "COULDN'T FINISH: Detectline couldn't finish this test (not caused by the site).",
    incomplete:
      "INCOMPLETE: the test stopped at a verification step on the site (CAPTCHA, email confirmation). See the summary.",
    cancelled: "CANCELLED.",
  }[r.status as "passed" | "failed" | "error" | "incomplete" | "cancelled"];
  return [
    `${head ?? r.status} ${r.name} on ${r.url}${r.device !== "desktop" ? ` (${r.device})` : ""}`,
    ...(r.summary ? [`Summary: ${r.summary}`] : []),
    ...(r.problems.length
      ? ["Problems:", ...r.problems.map((p) => `- ${p.what}${p.where ? ` (${p.where})` : ""}`)]
      : []),
    `Details, screenshots and recording: ${r.detailsUrl}`,
    ...(r.reproUrl
      ? [
          `Playwright test that reproduces it (needs a signed-in browser to download): ${r.reproUrl}`,
        ]
      : []),
  ].join("\n");
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** An MCP server bound to the key's team. */
export function buildMcpServer(key: ApiKeyContext): McpServer {
  const server = new McpServer({ name: "detectline", version: "1.0.0" });

  server.registerTool(
    "list_projects",
    {
      title: "List Detectline projects",
      description: `The projects (GitHub repositories) of the team "${key.teamName}" that Detectline can test.`,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      const projects = await teamProjects(key);
      if (!projects.length)
        return text(
          "The team has no projects yet. Connect a GitHub repository in Detectline first.",
        );
      const lines = [];
      for (const p of projects) {
        const flows = await listFlows(p.id);
        lines.push(
          flows.length ? `${p.name} (saved flows: ${flows.map((f) => f.name).join(", ")})` : p.name,
        );
      }
      return text(lines.join("\n"));
    },
  );

  server.registerTool(
    "run_test",
    {
      title: "Run a Detectline test",
      description:
        "Start a Detectline test: an AI agent opens the URL in a real browser and goes through the flow like a user, " +
        "checking text, totals and errors. Runs on the team's Anthropic API key. Returns a run_id; " +
        "the result takes a few minutes, so call get_test_result with it.",
      inputSchema: {
        project: z.string().describe("The project, as owner/repo (see list_projects)"),
        url: z.string().describe("Public https address to test, such as a preview or staging URL"),
        flow: z
          .string()
          .optional()
          .describe("Name of one of the project's saved flows (see list_projects)"),
        instructions: z
          .string()
          .min(10)
          .max(2000)
          .optional()
          .describe(
            "What to test, in plain words. Added to the saved flow if one is given; otherwise defaults to the main pages and flows.",
          ),
        device: z
          .enum(["desktop", ...MOBILE_DEVICES])
          .optional()
          .describe("Screen to test on. Defaults to desktop."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async (args) => {
      if (key.scope !== "full") {
        return failure(
          "This API key can only read results. Use a key with full access to start tests.",
        );
      }
      if (!/^https:\/\//i.test(args.url)) return failure(ERROR_TEXT.url_not_allowed);
      const repo = await teamProject(key, args.project.trim());
      if (!repo) {
        return failure(
          `No project named ${args.project} in this team. Call list_projects to see the names.`,
        );
      }
      const flow = args.flow ? await findFlow(repo.id, args.flow) : null;
      if (args.flow && !flow) {
        return failure(
          `No saved flow named "${args.flow}" in ${repo.fullName}. Call list_projects to see the saved flows.`,
        );
      }
      const extra = args.instructions?.trim();
      const result = await startApiRun({
        teamId: key.teamId,
        repoId: repo.id,
        repoFullName: repo.fullName,
        url: args.url.trim(),
        name: flow?.name ?? "MCP test",
        instructions: flow
          ? extra
            ? `${flow.instructions}\n\nAlso: ${extra}`.slice(0, 2000)
            : flow.instructions
          : extra || DEFAULT_API_INSTRUCTIONS,
        device: args.device ?? "desktop",
        triggeredBy: `mcp: ${key.name}`,
        apiKeyId: key.id,
        keyLimitUsd: key.monthlyLimitUsd,
      });
      if (!result.ok) return failure(ERROR_TEXT[result.error]);
      return text(
        `Started test ${result.runId} on ${args.url} (estimated $${result.estimateUsd.toFixed(2)}).\n` +
          `Call get_test_result with run_id "${result.runId}" to get the result.`,
      );
    },
  );

  server.registerTool(
    "get_test_result",
    {
      title: "Get a Detectline test result",
      description:
        "The status of a Detectline test and, once it's done, what it found. Waits up to wait_seconds for the test to finish.",
      inputSchema: {
        run_id: z.string().describe("The run_id that run_test returned"),
        wait_seconds: z
          .number()
          .int()
          .min(0)
          .max(MAX_WAIT_S)
          .optional()
          .describe(`How long to wait for the test to finish, 0 to ${MAX_WAIT_S}. Defaults to 45.`),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) => {
      const deadline = Date.now() + (args.wait_seconds ?? 45) * 1000;
      let run = await teamRun(key, args.run_id.trim());
      if (!run) return failure(`No test ${args.run_id} in this team.`);
      while (!view(run).done && Date.now() + POLL_MS <= deadline) {
        await sleep(POLL_MS);
        run = (await teamRun(key, run.id)) ?? run;
      }
      const r = view(run);
      return { ...text(resultText(r)), structuredContent: r as unknown as Record<string, unknown> };
    },
  );

  return server;
}

export async function mcpRoutes(app: FastifyInstance) {
  app.post(
    "/mcp",
    {
      preHandler: requireApiKey,
      config: {
        rateLimit: {
          max: 120,
          timeWindow: "1 minute",
          hook: "preHandler",
          keyGenerator: (req) => `mcp:${req.apiKey?.id ?? clientIp(req)}`,
        },
      },
    },
    async (req, reply) => {
      const server = buildMcpServer(req.apiKey!);
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      reply.hijack();
      reply.raw.on("close", () => {
        void transport.close();
        void server.close();
      });
      try {
        await server.connect(transport);
        await transport.handleRequest(req.raw, reply.raw, req.body);
      } catch (err) {
        req.log.error({ err }, "Couldn't process the MCP request");
        if (!reply.raw.headersSent) {
          reply.raw.writeHead(500, { "content-type": "application/json" });
          reply.raw.end(
            JSON.stringify({
              jsonrpc: "2.0",
              error: { code: -32603, message: "Internal error" },
              id: null,
            }),
          );
        }
      }
    },
  );

  const notAllowed = async (_req: unknown, reply: import("fastify").FastifyReply) =>
    reply
      .code(405)
      .header("allow", "POST")
      .send({
        jsonrpc: "2.0",
        error: { code: -32000, message: "Method not allowed." },
        id: null,
      });
  app.get("/mcp", notAllowed);
  app.delete("/mcp", notAllowed);
}
