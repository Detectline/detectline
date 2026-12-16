/**
 * An agent stuck on the same action: if the model keeps asking for the same action (same tool + same input)
 * from the same page state, the result doesn't change and only steps and tokens are spent. Repeated checks
 * are skipped in FinishGuard; this is for actions that change the page (click, goto, type...). A -> B -> A
 * loops are caught too: the page state comes from the full view sent to the model.
 */
import { createHash } from "node:crypto";
import { isCheckTool } from "./conversation";

/** The same action runs at most this many times from the same page state; later ones are skipped. */
export const REPEAT_ACTION_LIMIT = 2;
/** The run is stopped after this many skipped repeats in a row (loop.ts). */
export const REPEATING_ACTIONS_STOP = 3;

// Tools that don't change the page or have their own limit don't count
const EXEMPT = new Set(["look", "finish", "get_test_card", "get_otp"]);

// Text going to the model: English
export const REPEATED_ACTION_MESSAGE =
  "Skipped: you already did exactly this twice from this exact page state, so doing it again will not change anything. " +
  "Try a different way forward (another control, another page). If the control should have done something and did not, " +
  "show that with a check and report it instead of repeating it. If this part cannot be tested, call finish and say so in the summary.";

export class RepeatedActions {
  private readonly done = new Map<string, number>();
  private consecutive = 0;
  // The key of the last counted action (for forgiveLast)
  private lastKey: string | null = null;

  private static key(name: string, input: Record<string, unknown>, view: string): string {
    const page = createHash("sha256").update(view).digest("hex");
    return `${name}:${JSON.stringify(input)}:${page}`;
  }

  /**
   * The message for the model if the action already ran REPEAT_ACTION_LIMIT times from this page state
   * (the action isn't run), otherwise null and the action is counted. `view`: the full page the model saw
   * when making this decision; nothing is counted if it's empty (no observation yet).
   */
  check(name: string, input: Record<string, unknown>, view: string): string | null {
    this.lastKey = null;
    if (!view || EXEMPT.has(name) || isCheckTool(name)) {
      this.consecutive = 0;
      return null;
    }
    const key = RepeatedActions.key(name, input, view);
    const count = this.done.get(key) ?? 0;
    if (count >= REPEAT_ACTION_LIMIT) {
      this.consecutive += 1;
      return REPEATED_ACTION_MESSAGE;
    }
    this.done.set(key, count + 1);
    this.lastKey = key;
    this.consecutive = 0;
    return null;
  }

  /**
   * The last counted action doesn't count: the site rejected the request (HTTP 429 rate limit) or dropped
   * the session, so the action's result couldn't be seen. Retrying the same action isn't being stuck
   * (browser/rate-limit.ts, browser/session-drop.ts).
   */
  forgiveLast(): void {
    if (this.lastKey === null) return;
    const count = this.done.get(this.lastKey) ?? 0;
    if (count <= 1) this.done.delete(this.lastKey);
    else this.done.set(this.lastKey, count - 1);
    this.lastKey = null;
  }

  /** The model isn't progressing with skipped repeats in a row: the run should be stopped. */
  get stuck(): boolean {
    return this.consecutive >= REPEATING_ACTIONS_STOP;
  }
}
