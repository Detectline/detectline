/**
 * Every Better Auth endpoint (/api/auth/...) goes through here: sign-up, sign-in, sign-out,
 * session info, etc. We turn the Fastify request into a standard Fetch request for Better Auth.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { auth, githubLoginEnabled } from "../auth";

export async function authRoutes(app: FastifyInstance) {
  // Which methods the sign-in page should show (no session required)
  app.get("/auth-config", async () => ({ github: githubLoginEnabled }));

  // Password reset requests are also limited per IP (they send email); the rest is the same
  app.post(
    "/api/auth/request-password-reset",
    { config: { rateLimit: { max: 10, timeWindow: "1 hour" } } },
    forward,
  );

  // Email changes send email too: limited per IP
  app.post(
    "/api/auth/change-email",
    { config: { rateLimit: { max: 10, timeWindow: "1 hour" } } },
    forward,
  );

  app.route({
    method: ["GET", "POST"],
    url: "/api/auth/*",
    handler: forward,
  });
}

/** Passes the Fastify request to Better Auth and writes back the response (with cookies). */
async function forward(req: FastifyRequest, reply: FastifyReply) {
  const url = new URL(req.url, `http://${req.headers.host}`);

  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    // We rebuild the body, so the old length is no longer valid
    if (!value || key === "content-length") continue;
    headers.append(key, Array.isArray(value) ? value.join(", ") : String(value));
  }

  const request = new Request(url, {
    method: req.method,
    headers,
    body: req.method === "GET" || req.body == null ? undefined : JSON.stringify(req.body),
  });

  const response = await auth.handler(request);

  reply.status(response.status);
  response.headers.forEach((value, key) => {
    if (key !== "set-cookie") reply.header(key, value);
  });
  const cookies = response.headers.getSetCookie();
  if (cookies.length) reply.header("set-cookie", cookies);

  // Better Auth's response is passed through as is (content type from its header)
  // nosemgrep: direct-response-write
  return reply.send(response.body ? await response.text() : null);
}
