/**
 * Team API keys: the CLI, CI and the MCP server call with "Authorization: Bearer dl_…".
 *
 * - Key: "dl_" + base64url of 32 random bytes. Shown only once, at creation; the database keeps its
 *   SHA-256 (a leaked database backup doesn't give out keys).
 * - Keys belong to the team: tests started with them run on the team's Anthropic key and count
 *   toward the team's monthly limit. The owner creates and revokes them.
 * - Keys can be restricted: expiry, read-only, a single project and a monthly spending limit (this
 *   month's total of tests started with the key; runs.api_key_id).
 * - Last use is written at most once a minute.
 */
import { createHash, randomBytes } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import { and, eq, gt, gte, isNull, lt, or, sql } from "drizzle-orm";
import { db } from "./db/client";
import { apiKeys, runs, teams } from "./db/schema";
import { SPENT, monthStart } from "./teams/spend-limits";

export const API_KEY_RE = /^dl_[A-Za-z0-9_-]{43}$/;
export const MAX_KEYS_PER_TEAM = 10;

export const API_KEY_SCOPES = ["full", "read"] as const;
export type ApiKeyScope = (typeof API_KEY_SCOPES)[number];

export interface ApiKeyContext {
  id: string;
  teamId: string;
  teamName: string;
  name: string;
  scope: ApiKeyScope;
  /** If set, the key sees only this project */
  repoId: number | null;
  monthlyLimitUsd: number | null;
}

declare module "fastify" {
  interface FastifyRequest {
    apiKey?: ApiKeyContext;
  }
}

export const hashKey = (key: string) => createHash("sha256").update(key).digest("hex");

/** New key: the plain value (shown once), its prefix and hash. */
export function generateKey(): { key: string; prefix: string; hash: string } {
  const key = `dl_${randomBytes(32).toString("base64url")}`;
  return { key, prefix: key.slice(0, 11), hash: hashKey(key) };
}

/** Finds a Bearer key; null if invalid or revoked. */
export async function findKey(raw: string | undefined): Promise<ApiKeyContext | null> {
  const m = /^Bearer\s+(\S+)$/i.exec(raw ?? "");
  if (!m || !API_KEY_RE.test(m[1]!)) return null;
  const [row] = await db
    .select({
      id: apiKeys.id,
      teamId: apiKeys.teamId,
      name: apiKeys.name,
      teamName: teams.name,
      scope: apiKeys.scope,
      repoId: apiKeys.repoId,
      monthlyLimitUsd: apiKeys.monthlyLimitUsd,
    })
    .from(apiKeys)
    .innerJoin(teams, eq(teams.id, apiKeys.teamId))
    .where(
      and(
        eq(apiKeys.hash, hashKey(m[1]!)),
        isNull(apiKeys.revokedAt),
        or(isNull(apiKeys.expiresAt), gt(apiKeys.expiresAt, new Date())),
      ),
    );
  if (!row) return null;
  // Last use (at most one write per minute)
  const minuteAgo = new Date(Date.now() - 60_000);
  void db
    .update(apiKeys)
    .set({ lastUsedAt: new Date() })
    .where(
      and(
        eq(apiKeys.id, row.id),
        or(isNull(apiKeys.lastUsedAt), lt(apiKeys.lastUsedAt, minuteAgo)),
      ),
    )
    .catch(() => {});
  return { ...row, scope: row.scope === "read" ? "read" : "full" };
}

/** What tests started with this key cost this month (estimate while running). */
export async function keySpentThisMonth(
  keyId: string,
  tx: Pick<typeof db, "select"> = db,
  now = new Date(),
): Promise<number> {
  const [row] = await tx
    .select({
      sum: sql<string>`coalesce(sum(${SPENT}), 0)`,
    })
    .from(runs)
    .where(and(eq(runs.apiKeyId, keyId), gte(runs.createdAt, monthStart(now))));
  return Math.round(Number(row?.sum ?? 0) * 1e6) / 1e6;
}

/** Requires an API key (401 otherwise). Sets req.apiKey. */
export async function requireApiKey(req: FastifyRequest, reply: FastifyReply) {
  const key = await findKey(req.headers.authorization);
  if (!key) {
    return reply.code(401).header("www-authenticate", 'Bearer realm="detectline"').send({
      error: "unauthorized",
      message: "Send a Detectline API key as 'Authorization: Bearer dl_…'.",
    });
  }
  req.apiKey = key;
}
