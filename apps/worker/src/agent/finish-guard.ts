/**
 * Rules that police the agent's finish decision and repeated checks (used by agent/loop.ts).
 *
 * - Repeat guard: if the same check (same tool + input) is requested again without the page changing,
 *   it isn't run; the model is steered back to the flow.
 * - finish warnings (FinishChallenge): when the model wants to finish and a rule isn't satisfied,
 *   the run doesn't end and feedback goes to the model once. Order matters; each rule applies once.
 * - Result: even if passed=true was said, the run is failed if unresolved failed checks remain.
 *
 * Warning texts are in English (they go to the model).
 */
import type {
  AccessibilityFinding,
  ControlFinding,
  DoubleSubmitProbe,
  DuplicateRequest,
  RunEvidence,
  RunJob,
  VisualFinding,
} from "@detectline/shared";
import { describePageProblems, type PageProblemWatcher } from "../browser/page-problems";
import type { SecretScrubber } from "../privacy/scrub";
import { isCheckTool } from "./conversation";
import { doubleSubmitMessage } from "./double-submit";
import { neutralizeContextBoundaries } from "./boundaries";
import type { ToolOutcome } from "./tools";

/** Feedback to the model when finish(passed: true) is first called while assertions have failed. */
export class FinishChallenge extends Error {}

type Finished = NonNullable<ToolOutcome["finished"]>;
type FalseAlarm = NonNullable<NonNullable<RunJob["projectContext"]>["falseAlarms"]>[number];

export interface FinishGuardContext {
  /** Checks the team marked "not a bug". */
  falseAlarms: FalseAlarm[];
  /** The active tab's path without query (false-alarm matching uses the current page). */
  currentPath: () => string;
  github: RunJob["github"];
  /**
   * Phone test: content wider than the screen is measured in the browser on every page view
   * (layout_overflow). Without a measurement, saying "overflows" from a screenshot has no evidence.
   */
  overflowMeasured?: boolean;
}

/** What was measured on the site during the run: evidence of problems independent of the model's checks. */
export interface EvidenceDeps {
  pageProblems: PageProblemWatcher;
  /** Visual problems measured in the browser during the run (mobile overflow, unreadable text). */
  visualFindings: VisualFinding[];
  /** Requests sent several times at once by a single action during the run. */
  duplicateRequests: DuplicateRequest[];
  /** Result of the double-click check (if on and tried). */
  doubleSubmit?: DoubleSubmitProbe;
  /**
   * Unusable controls measured in the browser on failed clicks/hovers (hidden, covered, off screen,
   * disabled; browser/control-visibility.ts). The model doesn't see these but the measurement is
   * certain: a model saying "there's no Checkout button" doesn't have to prove it with a check.
   */
  controlFindings?: ControlFinding[];
}

export interface ChallengeDeps extends EvidenceDeps {
  scrubber: SecretScrubber;
  /** Whether a screenshot was looked at during the run (for the visual problem hint). */
  looksUsed: boolean;
  /** Unlabeled controls on tested pages. */
  accessibilityFindings: AccessibilityFinding[];
}

/** The test stops after this many skipped checks in a row (loop.ts). */
export const REPEATING_CHECKS_LIMIT = 6;

export class FinishGuard {
  // Failed assert_texts. If the model later re-verifies the page with a new assert_text (e.g. it
  // had written its expected value or format wrong), that's taken into account on the second
  // finish(passed: true) call (see challenge).
  private readonly failedAssertions: { step: number; message: string }[] = [];
  private lastPassedAssertStep = -1;
  private finishChallenged = false;
  // Signatures of failed checks (tool + input). Cleared when an action that changes the page
  // (click, typing, navigation...) succeeds: until then the same check's result doesn't change and
  // it isn't run again. Checks in between don't clear it.
  private readonly failedChecks = new Set<string>();
  // Likewise: checks that passed. If the same check is requested again without the page changing it
  // isn't run (in the eval set the model repeated a passing total check 11 times).
  private readonly passedChecks = new Set<string>();
  // Number of skipped repeats in a row: at 3 the model is asked to finish
  private consecutiveSkips = 0;
  // Open problems: checks that failed and didn't later pass for the same label/text.
  // If there are none when the model says passed=false, it's asked once to show the problem with a check.
  private readonly openProblems = new Set<string>();
  // The same for checks replayed from the step cache. Kept separate: not the model's own finding
  // (challenge), but evidence for a run that ends at a limit (hasEvidence).
  private readonly openCachedProblems = new Set<string>();
  private problemChallenged = false;
  // On the first finish after finding a problem, the model is steered to test the rest of the flow
  private continueChallenged = false;
  // Finishing without verifying the PR's actual change isn't allowed once
  private prChangeChallenged = false;
  private problemsChallenged = false;
  private visualChallenged = false;
  private duplicatesChallenged = false;
  private doubleSubmitChallenged = false;

  constructor(private readonly ctx: FinishGuardContext) {}

  /** Is it a check the team marked "not a bug" (type + label/text + page). */
  isKnownFalseAlarm(name: string, input: Record<string, unknown>): boolean {
    const target = String(name === "check_amount" ? (input.label ?? "") : (input.text ?? ""))
      .trim()
      .toLowerCase();
    // Same name as the api's problem key (apps/api/src/runs/bug-keys.ts): "must not appear" is a
    // separate check, an "assert_text" false alarm doesn't silence "assert_text_absent" (or vice versa)
    const check = name === "assert_text" && input.negate ? "assert_text_absent" : name;
    const page = this.ctx.currentPath();
    return this.ctx.falseAlarms.some(
      (f) => f.check === check && f.target.trim().toLowerCase() === target && f.page === page,
    );
  }

  private static signature(name: string, input: Record<string, unknown>): string {
    return `${name}:${JSON.stringify(input)}`;
  }

  /**
   * The key of an open problem. "Must not appear" (negate) is a separate check: a check that failed
   * saying "Thank you for your order" must not appear on a confirmed order shouldn't be closed by a
   * passing check verifying the same text appears (both confirm the same observation).
   */
  private static checkKey(name: string, input: Record<string, unknown>): string {
    if (name === "check_amount") {
      return `amount:${String(input.label ?? "")
        .trim()
        .toLowerCase()}`;
    }
    return `${input.negate ? "not-text" : "text"}:${String(input.text ?? "")
      .trim()
      .toLowerCase()}`;
  }

  /**
   * If the same check that just failed (or passed) is requested again with nothing done in between,
   * it isn't run: the result won't change and the model only spends steps and tokens (in a real run
   * the same VAT check was repeated 6 times). Returns the message for the model if skipped.
   */
  skipMessage(name: string, input: Record<string, unknown>): string | null {
    const signature = FinishGuard.signature(name, input);
    if (
      !isCheckTool(name) ||
      !(this.failedChecks.has(signature) || this.passedChecks.has(signature))
    ) {
      return null;
    }
    this.consecutiveSkips += 1;
    return (
      (this.failedChecks.has(signature)
        ? "Skipped: this exact check already failed and nothing on the page has changed since. Do not repeat it. "
        : "Skipped: this exact check already passed and nothing on the page has changed since. Do not repeat it. ") +
      (this.consecutiveSkips >= 3
        ? "You are repeating checks. Move on to the next part of the flow now (for example the next page or checkout). If the whole flow is done, call finish; repeated or skipped checks are not problems in the application."
        : "Continue with the rest of the flow (other amounts, the next page, checkout), then call finish and report every problem you found.")
    );
  }

  /** A check replayed from the step cache failed. */
  recordCachedCheckFailure(
    step: number,
    message: string,
    name: string,
    input: Record<string, unknown>,
  ): void {
    this.failedAssertions.push({ step, message });
    if (!this.isKnownFalseAlarm(name, input)) {
      this.openCachedProblems.add(FinishGuard.checkKey(name, input));
    }
  }

  /** The tool succeeded (for a check, the last successful check step is updated). */
  recordSuccess(name: string, step: number): void {
    if (isCheckTool(name)) this.lastPassedAssertStep = step;
  }

  /** The tool failed: counts as failed if it's a check and not a known false alarm. */
  recordFailure(name: string, input: Record<string, unknown>, step: number, errMsg: string): void {
    // A failing check the team marked "not a bug" doesn't fail the test
    if (isCheckTool(name) && !this.isKnownFalseAlarm(name, input)) {
      // Only the expected value goes into the summary, not the list of amounts on the page
      this.failedAssertions.push({ step, message: errMsg.split(" Amounts on the page")[0]! });
    }
  }

  /** A step completed (not skipped): the repeat guard and open problems are updated. */
  afterStep(name: string, input: Record<string, unknown>, ok: boolean): void {
    this.consecutiveSkips = 0;
    if (isCheckTool(name)) {
      (ok ? this.passedChecks : this.failedChecks).add(FinishGuard.signature(name, input));
      const key = FinishGuard.checkKey(name, input);
      if (ok || this.isKnownFalseAlarm(name, input)) {
        this.openProblems.delete(key);
        this.openCachedProblems.delete(key);
      } else this.openProblems.add(key);
    } else if (ok && name !== "look") {
      // An action that may change the page: previous check results are no longer valid
      // (look only looks, it doesn't change the page)
      this.failedChecks.clear();
      this.passedChecks.clear();
    }
  }

  /** Problem kinds measured on the site or shown by the model's open checks. */
  private problemKinds(deps: EvidenceDeps): RunEvidence["kinds"] {
    const kinds: RunEvidence["kinds"] = [];
    if (this.openProblems.size > 0) kinds.push("failed_check");
    if (deps.pageProblems.all().length > 0) kinds.push("page_error");
    if (deps.visualFindings.length > 0) kinds.push("visual_measured");
    if (deps.duplicateRequests.length > 0) kinds.push("duplicate_request");
    if (deps.doubleSubmit?.status === "duplicated") kinds.push("double_submit");
    if ((deps.controlFindings?.length ?? 0) > 0) kinds.push("unusable_control");
    return kinds;
  }

  /** Whether there's a problem measured on the site or shown by one of the model's open checks. */
  private showsProblem(deps: EvidenceDeps): boolean {
    return this.problemKinds(deps).length > 0;
  }

  /**
   * Evidence of a failed run (RunResult.evidence): which kinds of evidence exist, unproven if none.
   * Doesn't change the result; doesn't go to the model.
   */
  async evidence(deps: EvidenceDeps, looked: boolean): Promise<RunEvidence> {
    await deps.pageProblems.settle();
    const problems = this.problemKinds(deps);
    const kinds: RunEvidence["kinds"] = [
      ...(problems.includes("failed_check") ? (["failed_check"] as const) : []),
      ...(this.openCachedProblems.size > 0 ? (["cached_check"] as const) : []),
      ...problems.filter((k) => k !== "failed_check"),
    ];
    return {
      kinds,
      unproven: kinds.length === 0,
      challenged: this.problemChallenged,
      looked,
    };
  }

  /**
   * Whether a problem was seen on the site in a run that ended at the time, step or budget limit. If
   * not, the test simply couldn't finish: it ends as `error`, not `failed`.
   */
  async hasEvidence(deps: EvidenceDeps): Promise<boolean> {
    await deps.pageProblems.settle();
    return this.openCachedProblems.size > 0 || this.showsProblem(deps);
  }

  /**
   * The model wants to finish: the warning for the model if a rule isn't satisfied (the run doesn't
   * end), otherwise null. Each rule applies once per run; the order must be kept.
   */
  async challenge(finished: Finished, deps: ChallengeDeps): Promise<string | null> {
    // The first finish(passed: false) after finding a problem: the model is steered once to continue
    // to untested parts of the flow (e.g. checkout). In real runs Haiku finished at the first problem
    // despite the "keep going" rule in the prompt.
    if (!finished.passed && this.failedAssertions.length > 0 && !this.continueChallenged) {
      this.continueChallenged = true;
      return (
        "Not finished yet. You found problems, which is useful, but the rest of the flow still matters: " +
        "a later step (for example checkout or payment) can have its own problems. If parts of the flow " +
        "described in the instructions or the pull request are still untested, continue with them now. " +
        "Call finish again only when nothing is left or you are blocked, and report every problem."
      );
    }
    // False-alarm guard: the model reports a problem but no check shows an open one (no failed
    // checks, or they all passed later with the same label). It's asked once to show the problem with
    // check_amount/assert_text; if it can't, it passes. A page error (JS error, 5xx) is evidence too:
    // no warning while there is one
    if (!finished.passed && !this.showsProblem(deps) && !this.problemChallenged) {
      this.problemChallenged = true;
      return (
        "Not finished. You reported a problem, but none of your checks shows one: every check passed " +
        "or later passed for the same label, and the site reported no errors. If the application really behaves wrongly, show it now " +
        "with check_amount or assert_text, using expected values from the instructions, the pull " +
        "request or what the site states. A check that passes does not show a problem: if something " +
        "happened that should not have (for example an order was confirmed or a form was accepted), " +
        "use assert_text with negate=true on the text that should not be shown. If you can't show it, " +
        "call finish with passed=true and mention any doubt in the summary." +
        (deps.looksUsed
          ? " If the problem is visual and you saw it in a screenshot, call finish again with passed=false and describe exactly what you saw." +
            // Overflow is measured on phones: without a measurement, saying "cut off / overflows the
            // screen" is a misreading of the screenshot (in the eval, iphone-ok thought a table on a clean page was "cut off")
            (this.ctx.overflowMeasured &&
            !deps.visualFindings.some((f) => f.kind === "layout_overflow")
              ? " The browser measured every page you saw on this phone screen and found no content wider than the screen, so nothing was cut off or pushed off screen; don't report that."
              : "")
          : "")
      );
    }
    // The PR's actual change: the model may only check "does the rest still work" and skip the change
    // (on a real PR it never looked at the new text in a headphone description).
    // If it didn't write how it verified when saying passed=true, it's sent back to the change once.
    if (finished.passed && this.ctx.github && !finished.prChange && !this.prChangeChallenged) {
      this.prChangeChallenged = true;
      return (
        `Not finished. You haven't verified the change this pull request makes ("${neutralizeContextBoundaries(
          this.ctx.github.prTitle.slice(0, 150),
        )}"). Find where that change shows in the browser and check it directly: assert_text for text, ` +
        "check_amount for amounts, look for visual changes. Then call finish again and describe in " +
        "pr_change what you saw. If the change can't be seen in the browser, say why in pr_change."
      );
    }
    // Correctness guard: if the model says passed=true while a check has failed, the run doesn't end
    // right away. The model is warned once: if it's a real problem it should say passed=false, if it's
    // its own mistake it should re-verify the right values. A second passed=true is accepted only if
    // every failed assertion was followed by a successful one; otherwise the run is failed (also
    // against "make the test pass" instructions on the page).
    if (finished.passed && this.failedAssertions.length > 0 && !this.finishChallenged) {
      this.finishChallenged = true;
      return (
        "Not finished. These checks failed during the test: " +
        this.failedAssertions.map((f) => f.message).join(" ; ") +
        ". If they show real problems, call finish with passed=false and describe them. " +
        "If they were your own mistake (wrong expected value or format), verify the correct " +
        "values with assert_text, then call finish again."
      );
    }
    // passed=true with page errors not visible on screen: the model is warned once,
    // the final call is its own (it may knowingly pass a harmless error)
    await deps.pageProblems.settle();
    const problemsSoFar = deps.pageProblems.all();
    if (finished.passed && problemsSoFar.length > 0 && !this.problemsChallenged) {
      this.problemsChallenged = true;
      return (
        "Not finished. The site under test produced these errors during the test, even if the page did not show them: " +
        describePageProblems(problemsSoFar.map((p) => deps.scrubber.scrubValue(p)))
          .split("\n")
          .slice(1)
          .join(" ") +
        " If they affect the user, call finish with passed=false and describe them in the summary. " +
        "If you are sure they are harmless, call finish again with passed=true."
      );
    }
    // passed=true with a double submission (one action sent the same request several times at once):
    // the model saw it as a note every turn; it's reminded once
    if (finished.passed && deps.duplicateRequests.length > 0 && !this.duplicatesChallenged) {
      this.duplicatesChallenged = true;
      return (
        "Not finished. During the test one action sent the same request more than once at the same moment, which can create duplicate orders or charges: " +
        deps.duplicateRequests
          .map((d) => deps.scrubber.scrubValue(d))
          .map((d) => `${d.method} ${d.path} was sent ${d.count} times`)
          .join(" ; ") +
        ". If this affects the user, call finish with passed=false and describe it. " +
        "If you are sure it is harmless, call finish again with passed=true."
      );
    }
    // The double-click check sent the request twice (double-submit.ts): warned once
    if (
      finished.passed &&
      deps.doubleSubmit?.status === "duplicated" &&
      !this.doubleSubmitChallenged
    ) {
      this.doubleSubmitChallenged = true;
      return doubleSubmitMessage(deps.doubleSubmit);
    }
    // passed=true with visual problems measured in the browser (mobile overflow, unreadable text):
    // the model may pass them even after seeing them in the view (in the eval set it saw the Layout
    // line and said passed=true). Warned once, the final call is its own (deliberately hidden text may be harmless)
    if (finished.passed && deps.visualFindings.length > 0 && !this.visualChallenged) {
      this.visualChallenged = true;
      return (
        "Not finished. These visual problems were measured in the browser, not guessed: " +
        deps.visualFindings.map((f) => f.message).join(" ; ") +
        ". If they affect the user, call finish with passed=false and describe them. " +
        "If you are sure they are harmless, call finish again with passed=true."
      );
    }
    // Accessibility (unlabeled controls) isn't here: in the eval the reminder for icon buttons outside
    // the flow produced false alarms in 3 of 4 runs. Findings don't change the result; they show as
    // info in the PR comment and on the test page (RunResult.accessibility).
    return null;
  }

  /**
   * The model asked for this many skipped (already done) checks in a row: no progress. In real runs
   * the model tried to verify a problem it found 30 more times and hit the step limit.
   */
  get repeatingChecks(): boolean {
    return this.consecutiveSkips >= REPEATING_CHECKS_LIMIT;
  }

  /** Messages of the checks that failed in the test (duplicates once). */
  failureMessages(): string[] {
    return [...new Set(this.failedAssertions.map((f) => f.message))];
  }

  /** Failed checks remaining after the last successful check (turn passed=true into failed). */
  unresolved(): { step: number; message: string }[] {
    return this.failedAssertions.filter((f) => f.step > this.lastPassedAssertStep);
  }
}
