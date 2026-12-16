/**
 * Headers of requests from Server Components to the api.
 *
 * The browser's own requests reach the api through rewrites, carrying the X-Real-IP Caddy wrote.
 * A server-side fetch is a new request: unless we add the header, the api thinks it comes from the
 * web container and all users share one IP (Better Auth's per-IP limit lands in one shared bucket).
 * Clients can't write X-Real-IP: Caddy overwrites it on every request (deploy/Caddyfile).
 */
import { headers } from "next/headers";

export async function upstreamHeaders(): Promise<Record<string, string> | null> {
  const incoming = await headers();
  const cookie = incoming.get("cookie");
  if (!cookie) return null;
  const out: Record<string, string> = { cookie };
  const ip = incoming.get("x-real-ip");
  if (ip) out["x-real-ip"] = ip;
  return out;
}
