/**
 * POST /webhooks/github: the entry point for GitHub App events.
 *
 * 1. Signature: X-Hub-Signature-256, HMAC-SHA256 of the raw body with GITHUB_WEBHOOK_SECRET.
 *    So this plugin takes the body as text without parsing JSON.
 * 2. Dedup: the same X-GitHub-Delivery arriving twice within 24 hours isn't processed.
 * 3. Speed: GitHub expects a response within 10 seconds. 202 goes out first, the event is processed in the background.
 *
 * In production Caddy forwards https://<domain>/api/webhooks/* requests here.
 */
import type { FastifyInstance } from "fastify";
import { githubApp } from "../github/app";
import { trackBackground } from "../background";
import { redis } from "../redis";

type ReceiveEvent = Parameters<NonNullable<typeof githubApp>["webhooks"]["receive"]>[0];

/** Registers the POST /webhooks/github route (only if the GitHub App is configured). */
export async function githubWebhookRoutes(app: FastifyInstance) {
  const gh = githubApp;
  if (!gh) return;

  // Only within this plugin: the JSON body stays text
  app.addContentTypeParser(
    "application/json",
    { parseAs: "string", bodyLimit: 25 * 1024 * 1024 },
    (_req, body, done) => done(null, body),
  );

  app.post("/webhooks/github", async (req, reply) => {
    const header = (name: string) => {
      const v = req.headers[name];
      return Array.isArray(v) ? v[0] : v;
    };
    const id = header("x-github-delivery");
    const name = header("x-github-event");
    const signature = header("x-hub-signature-256");
    const body = req.body;

    if (!id || !name || !signature || typeof body !== "string") {
      return reply.code(400).send({ error: "bad_request" });
    }
    if (!(await gh.webhooks.verify(body, signature))) {
      return reply.code(401).send({ error: "invalid_signature" });
    }

    let payload: unknown;
    try {
      payload = JSON.parse(body);
    } catch {
      return reply.code(400).send({ error: "invalid_json" });
    }

    const key = `gh:delivery:${id}`;
    const fresh = await redis.set(key, "1", "EX", 86_400, "NX");
    if (fresh !== "OK") {
      return reply.code(200).send({ ok: true, duplicate: true });
    }

    reply.code(202).send({ ok: true });

    // Process after the response. On error the key is deleted so "Redeliver" on GitHub works.
    // Awaited on shutdown (background.ts): events aren't cut off during a deploy
    trackBackground(gh.webhooks.receive({ id, name, payload } as ReceiveEvent)).catch(
      async (err: unknown) => {
        req.log.error({ err, delivery: id, event: name }, "Couldn't process the GitHub event");
        await redis.del(key).catch(() => {});
      },
    );
  });
}
