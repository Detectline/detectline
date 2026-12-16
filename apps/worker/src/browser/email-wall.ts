/**
 * Email wall: the "check your inbox" screen after sign-up (or a password reset). Detectline can't open an
 * inbox; when the agent can't get past this screen it shouldn't think it's the site's bug. The screen
 * itself usually shows the step before it worked.
 *
 * - When seen, a note goes to the model once per page (agent/observation.ts).
 * - If the model says passed=false without evidence while on this screen, the run stays unfinished with
 *   a "no problems up to here" summary (incomplete: not failed; agent/loop.ts).
 *
 * Recognized from the page's visible text: a short page, no password field and a phrase like "check your
 * inbox / we sent a verification link". Deterministic and fail-open: a measurement error doesn't affect
 * the run, it just counts as "no wall".
 */
import type { Page } from "playwright";

/** Pages longer than this (e.g. an FAQ mentioning "check your email") don't count as a wall. */
export const EMAIL_WALL_MAX_TEXT = 3000;

const PATTERNS: RegExp[] = [
  // İngilizce
  /\bcheck your (?:e-?mail|inbox|mailbox)\b/i,
  /\b(?:verify|confirm|activate) your (?:e-?mail|account)\b/i,
  /\bwe(?:'ve| have)? (?:just )?(?:sent|e-?mailed) (?:you )?(?:a|an)\b.{0,40}?\b(?:link|code|e-?mail)\b/i,
  /\b(?:verification|confirmation|activation|magic|sign-?in|login) (?:link|e-?mail|code) (?:has been |was )?sent\b/i,
  // Turkish (\b only works with ASCII letters: not placed after words ending in a Turkish letter)
  /\be-?posta(?:nı|nızı)? (?:adresini(?:zi)? )?(?:kontrol|doğrula|onayla)/i,
  /\bgelen kutu(?:nu|nuzu|su)\b/i,
  /\b(?:doğrulama|onay|aktivasyon|etkinleştirme|giriş) (?:bağlantı|link|e-?posta|kod)\S* .{0,40}?gönder/i,
  /\bhesab(?:ını|ınızı) (?:doğrula|onayla|etkinleştir|aktifleştir)/i,
];

/** Does the text look like an email wall (independent of page measurement, pure function). */
export function looksLikeEmailWall(text: string, hasPasswordField: boolean): boolean {
  if (hasPasswordField) return false;
  const t = text.replace(/\s+/g, " ").trim();
  if (t.length === 0 || t.length > EMAIL_WALL_MAX_TEXT) return false;
  return PATTERNS.some((p) => p.test(t));
}

// Runs in the page: the main frame's visible text and a visible password field
const SCAN = `(() => {
  const text = (document.body && document.body.innerText) || "";
  const password = [...document.querySelectorAll('input[type="password"]')].some((el) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden";
  });
  return { text: text.slice(0, ${EMAIL_WALL_MAX_TEXT + 1}), password };
})()`;

/** Is the page an email wall. Never throws. */
export async function findEmailWall(page: Page): Promise<boolean> {
  if (page.isClosed()) return false;
  try {
    const found = (await page.mainFrame().evaluate(SCAN)) as { text: string; password: boolean };
    return looksLikeEmailWall(found.text, found.password);
  } catch {
    return false;
  }
}

// The texts below go to the model or the PR comment: English.

/** The note sent to the model when the wall is seen (once per page). */
export const EMAIL_WALL_NOTE =
  "This page waits for something in an email inbox (a confirmation link or code). Detectline cannot open email inboxes. " +
  "Reaching this screen usually means the step before it worked; the screen itself is not a bug in the application. " +
  "If the instructions give you the link or code, use it. Otherwise test everything else you can. " +
  "If the flow cannot go on without the email, call finish and say the flow worked up to the email confirmation screen: " +
  "passed=true if the instructions asked for nothing beyond this point, otherwise passed=false; the test is then reported as incomplete, not as a bug.";

/** The summary of a run ending at an email wall (when no problems were found; the run is unfinished). */
export function emailWallStopSummary(path: string): string {
  return (
    `No problems were found up to the email confirmation screen on ${path}. Detectline cannot open email inboxes, so the steps after it could not be tested. ` +
    "The screen is not a bug in the application: to test past it, let preview environments skip email confirmation or give Detectline a test account that is already confirmed."
  );
}
