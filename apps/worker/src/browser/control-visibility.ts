/**
 * Unusable control: when the agent's action on a control (link, button) fails, the reason is measured
 * exactly in the browser. The agent could see "there's no Checkout link" in a screenshot but couldn't
 * show it with checks; reproduction also said "no evidence".
 *
 * - hidden: the control is on the page but not visible (itself or a parent is display:none,
 *   visibility:hidden or zero-size). It isn't in the accessibility tree either, so it's not in the agent's view.
 * - covered: visible, but another element is at the clicked point (Playwright: "intercepts pointer events")
 * - outside_viewport: off screen and can't be scrolled into view
 * - disabled: disabled
 *
 * A control not on the page at all (the model may have misspelled the name) and a visible control only
 * hidden from the accessibility tree (aria-hidden: the user sees it) aren't findings.
 * Read only, doesn't change the page; never throws.
 */
import type { ControlFinding } from "@detectline/shared";
import type { Frame, Locator, Page } from "playwright";

type AriaRole = Parameters<Page["getByRole"]>[0];

export interface ControlProblem {
  reason: ControlFinding["reason"];
  /** Short detail (English): "display: none", "covered by <div class="toast">". */
  detail?: string;
}

/** Actions the measurement runs for (ones finding a control by role and name). */
export const CONTROL_ACTIONS = new Set(["click", "hover"]);

const MAX_CANDIDATES = 5;
const MAX_DETAIL = 120;

/**
 * The reason if the element is hidden with CSS, null if visible (runs in the browser). No function
 * definitions inside: tsx/esbuild adds __name to inner functions, which doesn't exist in the browser.
 */
const cssHiddenReason = (el: Element): string | null => {
  for (let e: Element | null = el; e; e = e.parentElement) {
    const s = getComputedStyle(e);
    const self = e === el;
    if (s.display === "none") return self ? "display: none" : "display: none on a parent element";
    if (s.visibility === "hidden" || s.visibility === "collapse")
      return self ? "visibility: hidden" : "visibility: hidden on a parent element";
  }
  const r = el.getBoundingClientRect();
  if (r.width < 1 || r.height < 1) return "zero size";
  return null;
};

/** The element on top, from the "<div …>…</div> intercepts pointer events" line in Playwright's call log. */
function coveringElement(message: string): string | undefined {
  const m = message.match(/(<[a-zA-Z][^>]*>)[^\n]*?\bintercepts pointer events/);
  if (!m) return undefined;
  const tag = m[1]!.replace(/\s+/g, " ");
  return tag.length > MAX_DETAIL - 12 ? `${tag.slice(0, MAX_DETAIL - 13)}…>` : tag;
}

/**
 * If all candidates are hidden with CSS, the first one's reason; null if one is visible on screen (the
 * user sees it). An unreadable element (e.g. removed at that moment) counts as visible.
 */
async function hiddenReason(candidates: Locator, count: number): Promise<string | null> {
  let first: string | null = null;
  for (let i = 0; i < Math.min(count, MAX_CANDIDATES); i++) {
    const r = await candidates
      .nth(i)
      .evaluate(cssHiddenReason)
      .catch(() => null);
    if (r === null) return null;
    first ??= r;
  }
  return first;
}

/**
 * Measures why an action by role + name failed; null if there's no measurable reason. `errMessage`:
 * Playwright's action error (with the call log).
 */
export async function diagnoseControl(
  target: Page | Frame,
  role: string,
  name: string,
  errMessage: string,
): Promise<ControlProblem | null> {
  try {
    if (!role || !name) return null;
    const all = target.getByRole(role as AriaRole, { name, includeHidden: true });
    const total = await all.count();
    if (total === 0) return null; // not on the page (the name may be wrong)

    const inTree = target.getByRole(role as AriaRole, { name });
    const inTreeCount = await inTree.count();
    // Not in the accessibility tree: hidden with CSS, or only aria-hidden (the user sees it)? If it's
    // in the tree but Playwright said "not visible": like zero size.
    if (inTreeCount === 0 || /element is not visible/.test(errMessage)) {
      const candidates = inTreeCount === 0 ? all : inTree;
      const reason = await hiddenReason(candidates, inTreeCount === 0 ? total : inTreeCount);
      return reason ? { reason: "hidden", detail: reason } : null;
    }

    // The control is visible but the action didn't happen: Playwright writes the reason to the call log
    if (/intercepts pointer events/.test(errMessage)) {
      const by = coveringElement(errMessage);
      return { reason: "covered", ...(by ? { detail: `covered by ${by}` } : {}) };
    }
    if (/outside of the viewport/.test(errMessage)) {
      return { reason: "outside_viewport", detail: "outside the screen and can't be scrolled to" };
    }
    if (/not enabled|element is disabled/.test(errMessage)) {
      return { reason: "disabled", detail: "disabled" };
    }
    return null;
  } catch {
    return null;
  }
}
