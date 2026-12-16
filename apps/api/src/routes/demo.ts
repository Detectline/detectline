/**
 * A first test on the demo store (runs/demo.ts):
 *   GET  /me/demo   remaining tries and the latest demo test
 *   POST /me/demo   starts the demo test (returns the running one if there is one)
 */
import type { FastifyInstance } from "fastify";
import { DEMO_LIMIT, demoState, startDemo } from "../runs/demo";
import { RUNS_BLOCKED_TEXT } from "../teams/run-block";
import { fromOwnSite, requireTeam, requireTeamPermission } from "../teams/context";

export async function demoRoutes(app: FastifyInstance) {
  app.get("/me/demo", { preHandler: requireTeam }, async (req) => demoState(req.team!.id));

  app.post("/me/demo", { preHandler: requireTeamPermission("runs.start") }, async (req, reply) => {
    if (!fromOwnSite(req)) return reply.code(403).send({ error: "forbidden" });
    const r = await startDemo(req.team!.id, req.user!.id);
    if (!r.ok && r.error === "runs_blocked")
      return reply.code(403).send({ error: r.error, message: RUNS_BLOCKED_TEXT });
    if (!r.ok && r.error === "no_model_key")
      return reply.code(409).send({
        error: r.error,
        message: "Add your Anthropic API key on the Usage page to run tests.",
      });
    if (!r.ok)
      return reply.code(409).send({
        error: r.error,
        message: `You've used all ${DEMO_LIMIT} demo tests. Connect GitHub to test your own pull requests.`,
      });
    return reply.code(r.existing ? 200 : 201).send({ runId: r.runId, existing: r.existing });
  });
}
