/**
 * Tests started through the API (routes/v1.ts: CLI, CI, MCP). Like scheduled tests they don't wait
 * for approval: the key counts as the team's approval. The address must be a public https address;
 * the test's project is one of the team's repositories (settings, test accounts and notes come from it).
 *
 * The team needs an Anthropic key; the monthly limits are checked under the same lock as the
 * estimate hold.
 */
import { assertPublicUrl } from "@detectline/shared/net";
import type { RunDevice } from "@detectline/shared";
import { db } from "../db/client";
import { runsBlocked } from "../teams/run-block";
import { estimateForRepo, holdEstimate, lockTeam, modelBudgetFor } from "../costs";
import { hasModelKey } from "../teams/model-key";
import { repoModelTier } from "../github/approvals";
import { checkMemberLimit, checkTeamLimit } from "../teams/spend-limits";
import { keySpentThisMonth } from "../api-keys";
import { enqueueRun, insertRun, type NewRun } from "./create";

export interface ApiRunInput {
  teamId: string;
  repoId: number;
  repoFullName: string;
  url: string;
  name: string;
  instructions: string;
  device: RunDevice;
  /** "api: <key name>" or the name of the person who started it */
  triggeredBy: string;
  /** The key that started the test and its monthly limit (if any); null when started by a person */
  apiKeyId: string | null;
  keyLimitUsd: number | null;
  /** The person who started it: their monthly limit in the team is checked */
  userId?: string;
  /** Default "api" */
  trigger?: "api" | "manual";
}

export type ApiRunResult =
  | { ok: true; runId: string; estimateUsd: number }
  | {
      ok: false;
      error:
        | "url_not_allowed"
        | "no_model_key"
        | "monthly_limit"
        | "key_limit"
        | "member_limit"
        | "runs_blocked";
      detail?: string;
    };

export async function startApiRun(input: ApiRunInput): Promise<ApiRunResult> {
  try {
    await assertPublicUrl(input.url);
  } catch (err) {
    return { ok: false, error: "url_not_allowed", detail: (err as Error).message };
  }
  if (!(await hasModelKey(input.teamId))) return { ok: false, error: "no_model_key" };
  const model = await repoModelTier(input.repoId);
  const { estimateUsd } = await estimateForRepo(input.repoId, model);
  const run: NewRun = {
    baseUrl: input.url,
    flow: { name: input.name, instructions: input.instructions },
    teamId: input.teamId,
    trigger: input.trigger ?? "api",
    triggeredBy: input.triggeredBy,
    triggeredByUserId: input.userId ?? null,
    repoId: input.repoId,
    repoFullName: input.repoFullName,
    device: input.device,
    model,
    modelBudgetUsd: modelBudgetFor(estimateUsd),
    apiKeyId: input.apiKeyId ?? undefined,
  };
  const result = await db.transaction(
    async (
      tx,
    ): Promise<
      { error: "monthly_limit" | "key_limit" | "member_limit" | "runs_blocked" } | { runId: string }
    > => {
      await lockTeam(tx, input.teamId);
      if (await runsBlocked(input.teamId, tx)) return { error: "runs_blocked" };
      const limit = await checkTeamLimit(tx, { teamId: input.teamId, amountUsd: estimateUsd });
      if (!limit.ok) return { error: "monthly_limit" };
      // The key's own monthly limit (same lock: two concurrent requests can't exceed it together)
      if (input.userId) {
        const member = await checkMemberLimit(tx, {
          teamId: input.teamId,
          userId: input.userId,
          amountUsd: estimateUsd,
        });
        if (!member.ok) return { error: "member_limit" };
      }
      if (input.apiKeyId !== null && input.keyLimitUsd !== null) {
        const spent = await keySpentThisMonth(input.apiKeyId, tx);
        if (Math.round((spent + estimateUsd) * 1e6) / 1e6 > input.keyLimitUsd)
          return { error: "key_limit" };
      }
      const created = await insertRun(run, tx);
      await holdEstimate(tx, { runId: created.id, amountUsd: estimateUsd });
      return { runId: created.id };
    },
  );
  if (!("runId" in result)) return { ok: false, error: result.error };
  await enqueueRun(result.runId, run);
  return { ok: true, runId: result.runId, estimateUsd };
}
