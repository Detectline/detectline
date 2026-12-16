/** Auto-approve conditions that can be checked without calling GitHub (auto-approve.ts). */
import type { RunDevice } from "@detectline/shared";
import { totalEstimate } from "./estimate";

export type AutoApproveSkip =
  "not_auto" | "off" | "over_limit" | "no_author" | "not_allowed" | "not_member";

/** Whether the request can be auto-approved (the part checkable without GitHub). */
export function autoApproveCheck(
  a: { status: string; trigger: string; estimateUsd: number; devices?: RunDevice[] | null },
  maxUsd: number | null | undefined,
): { ok: true } | { ok: false; reason: AutoApproveSkip } {
  if (a.status !== "pending" || a.trigger !== "auto") return { ok: false, reason: "not_auto" };
  if (maxUsd === null || maxUsd === undefined) return { ok: false, reason: "off" };
  if (totalEstimate(a) > maxUsd) return { ok: false, reason: "over_limit" };
  return { ok: true };
}
