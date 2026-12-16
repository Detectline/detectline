/**
 * CAPTCHA and bot protection: Detectline doesn't solve CAPTCHAs. When the agent hits such a check it
 * shouldn't think it's the site's bug, nor try to solve it.
 *
 * - Checkbox (reCAPTCHA, hCaptcha, Turnstile): visible on the page; a note goes to the model once and
 *   switching into the CAPTCHA frame is refused (tools.ts).
 * - A blocking check: if an image puzzle (reCAPTCHA/hCaptcha challenge) or Cloudflare's "Just a moment..."
 *   interstitial is visible, the flow can't continue; the run is stopped and, if no problems were found,
 *   stays unfinished (incomplete: not failed; loop.ts).
 *
 * Recognized from the iframe's `src` attribute and visibility (even if the frame's content doesn't load);
 * the invisible reCAPTCHA v3 badge and a hidden waiting puzzle frame don't count. Deterministic and
 * fail-open: a measurement error doesn't affect the run, it just counts as "no CAPTCHA".
 */
import type { Page } from "playwright";

export type CaptchaKind = "recaptcha" | "hcaptcha" | "turnstile" | "cloudflare";

export interface CaptchaSighting {
  kind: CaptchaKind;
  /** true: a check blocking the flow (puzzle or interstitial); false: a checkbox on the page. */
  blocking: boolean;
}

/** Does the frame address belong to a CAPTCHA; invisible ones (v3, invisible) are null. */
export function captchaOfUrl(src: string): CaptchaSighting | null {
  const url = src.toLowerCase();
  if (/\/recaptcha\/(?:api2|enterprise)\/bframe/.test(url)) {
    return { kind: "recaptcha", blocking: true };
  }
  if (/\/recaptcha\/(?:api2|enterprise)\/anchor/.test(url)) {
    return /[?&]size=invisible\b/.test(url) ? null : { kind: "recaptcha", blocking: false };
  }
  if (/hcaptcha\.com\//.test(url)) {
    if (/[#&?]frame=challenge\b/.test(url)) return { kind: "hcaptcha", blocking: true };
    if (/[#&?]frame=checkbox(?!-invisible)\b/.test(url))
      return { kind: "hcaptcha", blocking: false };
    return null;
  }
  if (/challenges\.cloudflare\.com\/.*turnstile/.test(url)) {
    return { kind: "turnstile", blocking: false };
  }
  return null;
}

// Runs in the page: visible iframe addresses and a trace of the Cloudflare interstitial
const SCAN = `(() => {
  const frames = [];
  for (const f of document.querySelectorAll("iframe[src]")) {
    const r = f.getBoundingClientRect();
    const s = getComputedStyle(f);
    const shown =
      (typeof f.checkVisibility !== "function" ||
        f.checkVisibility({ opacityProperty: true, visibilityProperty: true })) &&
      s.visibility !== "hidden" &&
      r.width >= 20 &&
      r.height >= 20 &&
      r.bottom + scrollY > 0 &&
      r.right + scrollX > 0;
    if (shown) frames.push(f.src);
  }
  const interstitial =
    /^(?:just a moment|attention required|bir dakika)/i.test(document.title.trim()) &&
    !!document.querySelector(
      '#challenge-form, #challenge-running, #challenge-stage, script[src*="/cdn-cgi/challenge-platform/"]',
    );
  return { frames, interstitial };
})()`;

/** The CAPTCHA visible on the page (blocking ones first), otherwise null. Never throws. */
export async function findCaptcha(page: Page): Promise<CaptchaSighting | null> {
  if (page.isClosed()) return null;
  let widget: CaptchaSighting | null = null;
  for (const frame of page.frames()) {
    // The CAPTCHA's own frame isn't looked into
    if (frame !== page.mainFrame() && captchaOfUrl(frame.url())) continue;
    let found: { frames: string[]; interstitial: boolean };
    try {
      found = (await frame.evaluate(SCAN)) as typeof found;
    } catch {
      continue;
    }
    if (found.interstitial && frame === page.mainFrame()) {
      return { kind: "cloudflare", blocking: true };
    }
    for (const src of found.frames) {
      const seen = captchaOfUrl(src);
      if (seen?.blocking) return seen;
      widget ??= seen;
    }
  }
  return widget;
}

const LABELS: Record<CaptchaKind, string> = {
  recaptcha: "reCAPTCHA",
  hcaptcha: "hCaptcha",
  turnstile: "Cloudflare Turnstile",
  cloudflare: "Cloudflare bot check",
};

// The texts below go to the model or the PR comment: English.

/** The note sent to the model once when a checkbox is seen. */
export function captchaNote(kind: CaptchaKind): string {
  return (
    `This page has a CAPTCHA (${LABELS[kind]}). Detectline never solves CAPTCHAs: do not click it, switch to its frame or try to answer it. ` +
    "A CAPTCHA, or an error because it was not completed, is not a bug in the application. Test everything else you can. " +
    "If the flow cannot go on without it, call finish with passed=false and say that the flow stopped at the CAPTCHA; the test is then reported as incomplete, not as a bug."
  );
}

/** The tool result when switching into a CAPTCHA frame is refused. */
export function captchaFrameRefusal(kind: CaptchaKind): string {
  return (
    `Refused: this frame is a CAPTCHA (${LABELS[kind]}) and Detectline never solves CAPTCHAs. ` +
    "Continue with the rest of the page, or call finish with passed=false and say that the flow stopped at the CAPTCHA."
  );
}

/**
 * The summary of a run ending at a CAPTCHA. Without problems found the run is unfinished (`incomplete`);
 * with problems, they're written first and the run stays `failed`.
 */
export function captchaStopSummary(
  kind: CaptchaKind,
  path: string,
  problems: string[] = [],
): string {
  const stop =
    `The test stopped at a CAPTCHA (${LABELS[kind]}) on ${path}. Detectline does not solve CAPTCHAs, so the rest of the flow could not be tested. ` +
    "The CAPTCHA is not a bug in the application: to test past it, turn it off in preview environments or use the provider's test keys.";
  return problems.length > 0 ? `Problems found: ${problems.join(" ; ")}. ${stop}` : stop;
}
