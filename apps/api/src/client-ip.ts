/**
 * The request's real client IP.
 *
 * In prod a request comes through Cloudflare -> Caddy -> (web) -> api and X-Forwarded-For carries
 * several addresses; the client can write the leftmost one itself. Caddy writes the real IP from
 * Cloudflare (CF-Connecting-IP, only when it comes from Cloudflare addresses) to X-Real-IP and
 * overwrites any X-Real-IP the client sent (deploy/Caddyfile). So only this header is trusted, and
 * only with TRUST_PROXY=true; otherwise the connection's address is used.
 */
import { isIP } from "node:net";
import type { FastifyRequest } from "fastify";
import { env } from "./env";

export const CLIENT_IP_HEADER = "x-real-ip";

export function clientIpFrom(
  header: string | string[] | undefined | null,
  socketAddress: string | undefined,
  trustProxy = env.trustProxy,
): string {
  const value = Array.isArray(header) ? header[0] : header;
  const ip = value?.trim();
  if (trustProxy && ip && isIP(ip)) return ip;
  return socketAddress ?? "unknown";
}

export const clientIp = (req: FastifyRequest): string =>
  clientIpFrom(req.headers[CLIENT_IP_HEADER], req.socket.remoteAddress);
