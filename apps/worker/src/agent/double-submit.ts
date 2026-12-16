/**
 * Double-click check: users often click a submit button twice. If the button doesn't lock after the first
 * click (and the server doesn't dedupe), the order or payment goes through twice. The agent clicks once,
 * so it doesn't see this on its own.
 *
 * When the model says passed=true, the run's last "submit" click (the last click starting a mutating
 * request to the site's own address) is found; the flow is replayed in a clean browser up to that click
 * without asking the model, and that button is double-clicked. If the same request goes out twice at once
 * (browser/duplicate-requests.ts) the result is "duplicated"; the model is warned once at finish and the
 * final call is its own (finish-guard.ts).
 *
 * Off by default (DOUBLE_SUBMIT_PROBE_ENABLED): the flow runs once more on the customer's preview and creates
 * extra records (orders, sandbox payments). Never tried on a live payment environment. Every error is
 * swallowed as "inconclusive" (fail-open).
 */
import type { DoubleSubmitProbe } from "@detectline/shared";
import {
  openCleanSession,
  settleAfterAction,
  SKIPPED_TOOLS,
  type CleanSession,
  type CleanSessionDeps,
  type RecordedCall,
} from "./clean-session";
import { byRole } from "../browser/aria-refs";
import { isCheckTool } from "./conversation";
import { executeTool, getActiveTarget } from "./tools";

/** The longest the check may take (also limited by the run's remaining time). */
export const MAX_PROBE_MS = 60_000;
const MIN_PROBE_MS = 5_000;

export interface DoubleSubmitDeps extends CleanSessionDeps {
  calls: RecordedCall[];
  deadline: number;
  /** A live (real money) payment environment was seen on the page: no check. */
  livePayment: boolean;
  /** The button name comes from the site: written to the result masked. */
  clean: (text: string) => string;
}

/** The run's last submit click (the last successful click starting a mutating request). */
export function submitClickIndex(calls: RecordedCall[]): number {
  for (let i = calls.length - 1; i >= 0; i--) {
    const c = calls[i]!;
    if (c.tool === "click" && c.ok && (c.mutations ?? 0) > 0) return i;
  }
  return -1;
}

/**
 * Tries the last submit click with a double click in a clean browser. null if there's no submit click
 * (nothing to try); never throws.
 */
export async function probeDoubleSubmit(d: DoubleSubmitDeps): Promise<DoubleSubmitProbe | null> {
  const index = submitClickIndex(d.calls);
  if (index === -1) return null;
  const started = Date.now();
  const click = d.calls[index]!;
  const target = {
    role: String(click.input.role ?? "").slice(0, 40),
    name: d.clean(String(click.input.name ?? "")).slice(0, 200),
  };
  const result = (
    status: DoubleSubmitProbe["status"],
    rest: Partial<DoubleSubmitProbe> = {},
  ): DoubleSubmitProbe => ({ status, target, ...rest, durationMs: Date.now() - started });

  if (d.livePayment) return result("inconclusive", { reason: "live_payment" });
  const until = Math.min(d.deadline, started + MAX_PROBE_MS);
  if (until - started < MIN_PROBE_MS) return result("inconclusive", { reason: "timeout" });

  let session: CleanSession | undefined;
  try {
    session = await openCleanSession(d, until);
    const { ctx } = session;
    // Up to the submit click only actions that worked in the run are replayed (checks aren't needed)
    for (const call of d.calls.slice(0, index)) {
      if (SKIPPED_TOOLS.has(call.tool) || isCheckTool(call.tool) || !call.ok) continue;
      if (Date.now() > until) return result("inconclusive", { reason: "timeout" });
      try {
        await executeTool(ctx, call.tool, call.input);
      } catch {
        return result("inconclusive", { reason: "action_failed" });
      }
      await settleAfterAction(session);
    }
    session.duplicates.drain();
    // The user's double click: two click events back to back (with dblclick)
    try {
      // The index of a control picked by ref is in the record (browser/aria-refs.ts)
      const all = byRole(
        getActiveTarget(ctx),
        String(click.input.role),
        String(click.input.name ?? ""),
      );
      await (typeof click.input.nth === "number" ? all.nth(click.input.nth) : all.first()).click({
        clickCount: 2,
        timeout: 10_000,
      });
    } catch {
      return result("inconclusive", { reason: "action_failed" });
    }
    await settleAfterAction(session);
    const duplicate = session.duplicates.drain()[0];
    if (!duplicate) return result("guarded");
    return result("duplicated", {
      request: { ...duplicate, path: d.clean(duplicate.path).slice(0, 500) },
    });
  } catch {
    return result("inconclusive", { reason: "error" });
  } finally {
    await session?.session.close().catch(() => {});
  }
}

/** The warning shown to the model at finish (English). */
export function doubleSubmitMessage(p: DoubleSubmitProbe): string {
  const what = p.target ? `the ${p.target.role} ${JSON.stringify(p.target.name)}` : "the button";
  const req = p.request
    ? ` (${p.request.method} ${p.request.path} was sent ${p.request.count} times)`
    : "";
  return (
    `Not finished. In a separate browser the flow was repeated and ${what} was double-clicked the way users often do: ` +
    `the site sent the same request twice${req}, so a double click can create a duplicate order or charge. ` +
    "If this affects the user, call finish with passed=false and describe it. " +
    "If you are sure it is harmless (for example the second request is ignored), call finish again with passed=true."
  );
}
