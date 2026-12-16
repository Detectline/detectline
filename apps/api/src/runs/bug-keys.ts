/**
 * Pure helpers for problem memory (no database; separate so it can be unit tested).
 */
import type { StepResult } from "@detectline/shared";

const CHECKS = new Set(["check_amount", "assert_text"]);

export const normTarget = (t: string) => t.toLowerCase().replace(/\s+/g, " ").trim();

interface CheckOutcome {
  check: string;
  target: string;
  page: string;
  ok: boolean;
  detail: string;
}

/** A check step's id in problem memory (type, target, page); null if it isn't a check. */
export function checkOfStep(
  st: StepResult,
): { check: string; target: string; page: string; key: string } | null {
  if (!CHECKS.has(st.action) || !st.input) return null;
  const target = String(
    st.action === "check_amount" ? (st.input.label ?? "") : (st.input.text ?? ""),
  ).trim();
  if (!target) return null;
  // assert_text negate=true: "this text must not appear" is a separate check
  const check = st.action === "assert_text" && st.input.negate ? "assert_text_absent" : st.action;
  const page = (st.page ?? "").split("?")[0] || "/";
  return { check, target, page, key: `${check}|${normTarget(target)}|${page}` };
}

/** The last result per key of the checks in a test. */
export function finalChecks(steps: StepResult[]): CheckOutcome[] {
  const last = new Map<string, CheckOutcome>();
  for (const st of steps) {
    const c = checkOfStep(st);
    if (!c) continue;
    const { check, target, page, key } = c;
    last.set(key, {
      check,
      target: target.slice(0, 200),
      page,
      ok: st.ok,
      detail: st.detail.replace(/^Error:\s*/, "").slice(0, 400),
    });
  }
  return [...last.values()];
}

export interface CheckDiff {
  check: string;
  target: string;
  page: string;
  before: { ok: boolean; detail: string } | null;
  after: { ok: boolean; detail: string } | null;
  /** broke: was passing, now failing; fixed: the reverse; new / gone: only in one; same */
  change: "broke" | "fixed" | "new" | "gone" | "same";
}

const CHANGE_ORDER = { broke: 0, fixed: 1, new: 2, gone: 3, same: 4 } as const;

/** Aligns two tests' checks (by the finalChecks id from bug-keys.ts). */
export function diffChecks(before: StepResult[], after: StepResult[]): CheckDiff[] {
  const key = (c: { check: string; target: string; page: string }) =>
    `${c.check}|${normTarget(c.target)}|${c.page}`;
  const a = new Map(finalChecks(before).map((c) => [key(c), c]));
  const b = new Map(finalChecks(after).map((c) => [key(c), c]));
  const rows: CheckDiff[] = [];
  for (const k of new Set([...a.keys(), ...b.keys()])) {
    const x = a.get(k);
    const y = b.get(k);
    const base = (x ?? y)!;
    rows.push({
      check: base.check,
      target: base.target,
      page: base.page,
      before: x ? { ok: x.ok, detail: x.detail } : null,
      after: y ? { ok: y.ok, detail: y.detail } : null,
      change: !x ? "new" : !y ? "gone" : x.ok && !y.ok ? "broke" : !x.ok && y.ok ? "fixed" : "same",
    });
  }
  return rows.sort((p, q) => CHANGE_ORDER[p.change] - CHANGE_ORDER[q.change]);
}
