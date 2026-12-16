/**
 * Status page Worker (Cloudflare).
 *
 * - Static page: public/ (wrangler.toml [assets]); requests for existing files never reach the Worker
 * - GET /api/status: the page JSON computed by the last turn(s) (cached 30 s)
 * - /api/admin/*: manual incident management (admin.ts, ADMIN_TOKEN)
 * - Cron, every minute: tick.ts
 */
import type { Env } from "./config";
import { getCurrent } from "./store";
import { handleAdmin } from "./admin";
import { rerender, tick } from "./tick";

const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "x-content-type-options": "nosniff",
};

export default {
  async fetch(req, env): Promise<Response> {
    const url = new URL(req.url);
    const admin = await handleAdmin(req, env, async () => {
      await rerender(env);
    });
    if (admin) return admin;
    if (url.pathname === "/api/status") {
      if (req.method !== "GET" && req.method !== "HEAD") {
        return new Response("Method Not Allowed", { status: 405, headers: { allow: "GET, HEAD" } });
      }
      const json = await getCurrent(env.DB).catch(() => null);
      if (!json) {
        // The first turn hasn't run yet or D1 is unreachable
        return new Response(JSON.stringify({ error: "unavailable" }), {
          status: 503,
          headers: { ...JSON_HEADERS, "cache-control": "no-store", "retry-after": "60" },
        });
      }
      return new Response(json, {
        headers: { ...JSON_HEADERS, "cache-control": "public, max-age=30" },
      });
    }
    return env.ASSETS.fetch(req);
  },

  async scheduled(_event, env, ctx): Promise<void> {
    ctx.waitUntil(
      tick(env).then(
        () => undefined,
        (err) => console.error("status: turn failed", err),
      ),
    );
  },
} satisfies ExportedHandler<Env>;
