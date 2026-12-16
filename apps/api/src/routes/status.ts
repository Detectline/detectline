/**
 * GET /status: public component status (read by the status page, apps/status).
 *
 * From the monitor's (monitor.ts) findings only a status per component comes out:
 * operational / degraded / outage / maintenance. No counts, error messages or server names.
 * The result is cached in memory for 30 s, so frequent requests to the public address don't load
 * the database. Caddy forwards this address as /api/status straight to the api (deploy/Caddyfile).
 *
 * Rules: status-states.ts.
 */
import type { FastifyInstance } from "fastify";
import { env } from "../env";
import { findProblems } from "../monitor";
import {
  componentStates,
  type ComponentState,
  type StatusComponent,
  type StatusInput,
} from "../status-states";

const CACHE_MS = 30_000;

export interface StatusResponse {
  version: 1;
  generatedAt: string;
  components: Record<StatusComponent, ComponentState>;
}

export function statusRoutes(
  app: FastifyInstance,
  deps: { find?: typeof findProblems; now?: () => number } = {},
) {
  const find = deps.find ?? findProblems;
  const now = deps.now ?? Date.now;
  let cached: { at: number; body: StatusResponse } | null = null;

  app.get("/status", async (_req, reply) => {
    const t = now();
    if (!cached || t - cached.at >= CACHE_MS) {
      let input: StatusInput;
      try {
        const found = await find(new Date(t));
        input = {
          reachable: true,
          problems: found.problems.map((p) => p.kind),
          oldestQueuedMinutes: found.oldestQueuedMinutes,
          runsEnabled: env.runsEnabled,
          githubEnabled: env.githubEnabled,
        };
      } catch (err) {
        app.log.warn({ err }, "status: monitor didn't run (database or Redis)");
        input = {
          reachable: false,
          problems: [],
          oldestQueuedMinutes: null,
          runsEnabled: env.runsEnabled,
          githubEnabled: env.githubEnabled,
        };
      }
      cached = {
        at: t,
        body: {
          version: 1,
          generatedAt: new Date(t).toISOString(),
          components: componentStates(input),
        },
      };
    }
    // The status Worker asks for fresh data every minute; intermediate caches shouldn't keep it
    reply.header("cache-control", "no-store");
    return cached.body;
  });
}
