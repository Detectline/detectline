/**
 * The Anthropic API key tests run on. Each team adds its own key on the Usage page; it is stored
 * encrypted (SECRETS_KEY, context "anthropic_key:<team id>") and only decrypted when a test
 * starts, for the worker (GET /internal/runs/:id/model-key). A team without a key can't run tests.
 */
import { eq } from "drizzle-orm";
import { db } from "../db/client";
import { teams } from "../db/schema";
import { decryptSecret } from "../secrets";

export const modelKeyContext = (teamId: string) => `anthropic_key:${teamId}`;

/** Anthropic keys look like sk-ant-api03-…; anything else is a typo or another provider's key. */
export const ANTHROPIC_KEY_RE = /^sk-ant-[A-Za-z0-9_-]{20,200}$/;

/** What the settings page shows instead of the key: the last 4 characters. */
export const keyHint = (key: string) => `sk-ant-…${key.slice(-4)}`;

export type ModelKey = { key: string; source: "team" };

/** The key a team's tests run on, or null when the team hasn't added one. */
export async function modelKeyFor(teamId: string | null | undefined): Promise<ModelKey | null> {
  if (teamId) {
    const [row] = await db
      .select({ enc: teams.anthropicKeyEnc })
      .from(teams)
      .where(eq(teams.id, teamId));
    if (row?.enc) {
      try {
        return { key: decryptSecret(row.enc, modelKeyContext(teamId)), source: "team" };
      } catch (err) {
        // SECRETS_KEY changed without rotating: treat the key as missing, the team adds it again
        console.error(`[model-key] couldn't decrypt the key of team ${teamId}`, err);
      }
    }
  }
  return null;
}

/** Can this team start a test (has it added a key)? */
export async function hasModelKey(teamId: string | null | undefined): Promise<boolean> {
  if (!teamId) return false;
  const [row] = await db
    .select({ enc: teams.anthropicKeyEnc })
    .from(teams)
    .where(eq(teams.id, teamId));
  return Boolean(row?.enc);
}

export type KeyCheck = "ok" | "invalid" | "unreachable";

/** Asks Anthropic whether the key works (lists one model; costs nothing). */
async function checkWithAnthropic(key: string): Promise<KeyCheck> {
  try {
    const res = await fetch("https://api.anthropic.com/v1/models?limit=1", {
      headers: { "x-api-key": key, "anthropic-version": "2023-06-01" },
      signal: AbortSignal.timeout(8_000),
    });
    if (res.ok) return "ok";
    if (res.status === 401 || res.status === 403) return "invalid";
    return "unreachable";
  } catch {
    return "unreachable";
  }
}

let checker: (key: string) => Promise<KeyCheck> = checkWithAnthropic;

export const checkModelKey = (key: string) => checker(key);

/** Tests replace the call to Anthropic. */
export function setModelKeyChecker(fn: ((key: string) => Promise<KeyCheck>) | null) {
  checker = fn ?? checkWithAnthropic;
}
