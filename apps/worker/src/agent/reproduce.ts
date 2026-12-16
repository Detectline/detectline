/**
 * Reproducing the problem found: a failed run's steps are replayed in the same order in a clean browser
 * (a new session: no cookies, cart or session) without asking the model (0 tokens). We check whether the
 * problem's evidence shows up again:
 * - do checks that failed in the run (check_amount, assert_text) fail again at the same place
 * - are page errors seen in the run (JS errors, 5xx) seen again
 * - are visual problems measured in the run (mobile overflow, unreadable text, broken images) measured
 *   again on the same page (the same measurements run after each step)
 * - are controls that were unusable in the run (measured on failed clicks/hovers: hidden, covered, off
 *   screen, disabled; browser/control-visibility.ts) unusable again at the same step for the same reason.
 *   Problems the agent only described, like "no Checkout link on the phone", are proven this way.
 *
 * It reduces false alarms (a flaky problem becomes "not_reproduced") and adds a label confirming the
 * model's decision to the training trace. Never changes the run's result, the PR result or usage; every
 * error is swallowed as "inconclusive" (fail-open). Used by agent/loop.ts.
 *
 * Server-side state can affect the reproduction (e.g. a second sign-up with the same email): if an action
 * fails the result is "inconclusive" and doesn't count as evidence.
 */
import type { PageProblem, RunReproduction, VisualFinding } from "@detectline/shared";
import { diagnoseControl } from "../browser/control-visibility";
import { snapshot } from "../browser/session";
import type { HiddenText } from "../browser/visibility";
import { VisualFindings } from "./visual-findings";
import {
  openCleanSession,
  settleAfterAction,
  SKIPPED_TOOLS,
  type CleanSession,
  type CleanSessionDeps,
  type RecordedCall,
} from "./clean-session";
import { isCheckTool } from "./conversation";
import { executeTool, getActiveTarget } from "./tools";

export type { RecordedCall } from "./clean-session";

/** The longest reproduction time (also limited by the run's remaining time). */
export const MAX_REPRO_MS = 90_000;
/** No reproduction starts if less time than this remains. */
const MIN_REPRO_MS = 5_000;

export interface ReproduceDeps extends CleanSessionDeps {
  calls: RecordedCall[];
  /** Page errors seen in the run (evidence). */
  pageProblems: PageProblem[];
  /** Visual problems measured in the run (evidence; masked). */
  visualFindings?: VisualFinding[];
  /** Masks text in visual findings as in the run (so the comparison uses the same form). */
  maskText?: (text: string) => string;
  deadline: number;
}

const problemKey = (p: PageProblem) => `${p.kind}:${p.message}`;
const visualKey = (f: VisualFinding) => `${f.kind}:${f.path}:${f.text ?? ""}`;

/** Runs the run's visual measurements on the page in the clean session (the same as the loop's observation). */
async function measureVisuals(
  clean: CleanSession,
  into: VisualFindings,
  mobile: boolean,
  mask: (t: string) => string,
): Promise<void> {
  let hidden: HiddenText[] = [];
  let broken: string[] = [];
  const view = await snapshot(clean.ctx.page, null, {
    checkOverflow: mobile,
    onHiddenTexts: (h) => {
      hidden = h;
    },
    onBrokenImages: (b) => {
      broken = b;
    },
  });
  const url = clean.ctx.page.url();
  into.recordOverflow(url, view);
  into.recordHidden(url, hidden, mask);
  into.recordBrokenImages(url, broken.map(mask));
}

/** Tries to reproduce a failed run's problem in a clean browser; never throws. */
export async function reproduceFailure(d: ReproduceDeps): Promise<RunReproduction> {
  const started = Date.now();
  const failedChecks = d.calls.filter((c) => isCheckTool(c.tool) && !c.ok);
  const result = (
    status: RunReproduction["status"],
    rest: Partial<RunReproduction> = {},
  ): RunReproduction => ({
    status,
    checks: [],
    pageProblems: { original: d.pageProblems.length, seenAgain: 0 },
    replayedSteps: 0,
    ...rest,
    durationMs: Date.now() - started,
  });

  const visualOriginal = new Set((d.visualFindings ?? []).map(visualKey));
  const controlOriginal = d.calls.filter((c) => !c.ok && c.control).length;
  if (
    failedChecks.length === 0 &&
    d.pageProblems.length === 0 &&
    visualOriginal.size === 0 &&
    controlOriginal === 0
  ) {
    return result("inconclusive", { reason: "no_evidence" });
  }
  const until = Math.min(d.deadline, started + MAX_REPRO_MS);
  if (until - started < MIN_REPRO_MS) return result("inconclusive", { reason: "timeout" });

  let clean: CleanSession | undefined;
  const checks: RunReproduction["checks"] = [];
  let replayedSteps = 0;
  let controlSeen = 0;
  try {
    clean = await openCleanSession(d, until);
    const { ctx } = clean;
    const visuals = new VisualFindings();
    const mask = d.maskText ?? ((t: string) => t);
    const mobile = Boolean(d.session.device?.mobile);
    const measure = async () => {
      if (visualOriginal.size === 0 || !clean) return;
      await measureVisuals(clean, visuals, mobile, mask).catch(() => {});
    };
    await measure();

    const partial = (reason: NonNullable<RunReproduction["reason"]>) =>
      result("inconclusive", { reason, checks, replayedSteps });

    for (const call of d.calls) {
      if (SKIPPED_TOOLS.has(call.tool)) continue;
      if (Date.now() > until) return partial("timeout");
      let ok = true;
      let errMessage = "";
      try {
        await executeTool(ctx, call.tool, call.input);
      } catch (err) {
        ok = false;
        errMessage = err instanceof Error ? err.message : String(err);
      }
      // A control unusable in the run: is it unusable again at the same step for the same reason
      if (call.control && !ok) {
        const again = await diagnoseControl(
          getActiveTarget(ctx),
          String(call.input.role ?? ""),
          String(call.input.name ?? ""),
          errMessage,
        );
        if (again?.reason === call.control.reason) controlSeen += 1;
      }
      replayedSteps += 1;
      await settleAfterAction(clean);
      await measure();
      if (isCheckTool(call.tool)) {
        // If a check that passed in the run doesn't hold here, the page didn't reach the same state
        if (call.ok && !ok) return partial("action_failed");
        if (!call.ok) checks.push({ step: call.step, action: call.tool, failedAgain: !ok });
      } else if (call.ok && !ok) {
        // An action that worked in the run didn't work again: the rest won't happen on the same page
        return partial(call.sensitive ? "sensitive_step" : "action_failed");
      }
    }

    const original = new Set(d.pageProblems.map(problemKey));
    const seenAgain = new Set(
      clean.pageProblems
        .all()
        .map(problemKey)
        .filter((k) => original.has(k)),
    ).size;
    const visualSeen = new Set(
      visuals
        .all()
        .map(visualKey)
        .filter((k) => visualOriginal.has(k)),
    ).size;
    const evidence = checks.length + original.size + visualOriginal.size + controlOriginal;
    const reproduced =
      checks.filter((c) => c.failedAgain).length + seenAgain + visualSeen + controlSeen;
    const status: RunReproduction["status"] =
      reproduced === evidence ? "reproduced" : reproduced === 0 ? "not_reproduced" : "partial";
    return result(status, {
      checks,
      pageProblems: { original: original.size, seenAgain },
      ...(visualOriginal.size
        ? { visualFindings: { original: visualOriginal.size, seenAgain: visualSeen } }
        : {}),
      ...(controlOriginal
        ? { controls: { original: controlOriginal, seenAgain: controlSeen } }
        : {}),
      replayedSteps,
    });
  } catch {
    return result("inconclusive", { reason: "error", checks, replayedSteps });
  } finally {
    await clean?.session.close().catch(() => {});
  }
}
