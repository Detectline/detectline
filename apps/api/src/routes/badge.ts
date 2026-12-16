/**
 * README badge (badge/badge.ts): GET /badge/<token>.svg, public, no session required.
 * The endpoints that create and turn off the token are in the project settings (routes/access.ts, access/badge).
 */
import type { FastifyInstance } from "fastify";
import { badgeForToken } from "../badge/badge";
import { badgeSvg } from "../badge/svg";

export async function badgeRoutes(app: FastifyInstance) {
  app.get<{ Params: { file: string } }>(
    "/badge/:file",
    { config: { rateLimit: { max: 600, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const m = /^(.+)\.svg$/.exec(req.params.file);
      const state = m ? await badgeForToken(m[1]!) : null;
      reply
        .header("content-type", "image/svg+xml; charset=utf-8")
        // GitHub's image proxy (camo) caches it; the result updates within a few minutes
        .header("cache-control", "public, max-age=300, s-maxage=300")
        .header("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'")
        .header("x-content-type-options", "nosniff");
      // Invalid or turned-off link: a "not found" badge instead of a broken image in the README
      if (!state) return reply.code(404).send(badgeSvg("not found"));
      // The badge text is one of the fixed states (BadgeState); nothing from the request enters the SVG
      // nosemgrep: direct-response-write
      return reply.send(badgeSvg(state));
    },
  );
}
