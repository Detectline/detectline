/**
 * SMS / 2FA code wall: the phone counterpart of the email wall (email-wall.ts). A screen saying "enter
 * the code we sent to your phone", two-step verification or asking for an authenticator code. Detectline
 * can't receive SMS or read an authenticator app; when the agent can't get past this screen it shouldn't
 * think it's the site's bug. The screen itself usually shows the step before it worked.
 *
 * - When seen, a note goes to the model once per page (agent/observation.ts).
 * - If the model says passed=false without evidence while on this screen, the run stays unfinished with a
 *   "no problems up to here" summary (incomplete, reason "sms_code": not failed; agent/loop.ts).
 *
 * Recognized from the page's visible text, narrower than the email wall: a short page, no password field,
 * and the text must contain both a phrase saying a code was sent / is asked for and phone, SMS,
 * authenticator or two-step verification (a sign-up form with "phone number" and "discount code" fields
 * doesn't count). Only checked on the preview's own address: payment providers' OTP pages are solved with
 * get_otp. Deterministic and fail-open: a measurement error doesn't affect the run, it just counts as "no wall".
 */
import type { Page } from "playwright";

/** Pages longer than this (e.g. an FAQ mentioning an "SMS code") don't count as a wall. */
export const SMS_WALL_MAX_TEXT = 3000;

// A code was sent or is asked for
const CODE_ASKED: RegExp[] = [
  /\bwe(?:'ve| have)? (?:just )?(?:sent|texted)\b/i,
  /\bcode (?:was |has been )?sent\b/i,
  /\benter (?:the|your|a) (?:\d+-digit |six-digit )?(?:verification |security |one-time |authentication |sms |login |sign-?in |2fa )?code\b/i,
  /\b(?:verification|security|authentication|one-time) code\b/i,
  /\bauthenticator\b/i,
  // Turkish (\b only works with ASCII letters: not placed after words ending in a Turkish letter)
  /\b(?:doğrulama|güvenlik|onay|tek kullanımlık) ?kod/i,
  /\bkodu(?:nu)? (?:gir|yaz)/i,
  /gönderdiğimiz/i,
  /\bgönderilen .{0,30}kod/i,
];

// The code goes to a phone / SMS / authenticator, or two-step verification
const PHONE_OR_2FA: RegExp[] = [
  /\b(?:sms|text message|texted|phone|mobile|cell ?phone|authenticator)\b/i,
  // A masked number: +1 *** *** 1234, +90 5** *** ** 12
  /\+\d[\d\s*•·x-]{6,}\d/i,
  /\b(?:two-factor|2fa|two-step|2-step|multi-factor|mfa)\b/i,
  /\b(?:telefon|cep|mobil|kısa mesaj)/i,
  /(?:^|\s)[iİ]ki (?:adımlı|aşamalı|faktörlü)/i,
];

/** Does the text look like an SMS / 2FA code wall (independent of page measurement, pure function). */
export function looksLikeSmsWall(text: string, hasPasswordField: boolean): boolean {
  if (hasPasswordField) return false;
  const t = text.replace(/\s+/g, " ").trim();
  if (t.length === 0 || t.length > SMS_WALL_MAX_TEXT) return false;
  return CODE_ASKED.some((p) => p.test(t)) && PHONE_OR_2FA.some((p) => p.test(t));
}

// Runs in the page: the main frame's visible text and a visible password field
const SCAN = `(() => {
  const text = (document.body && document.body.innerText) || "";
  const password = [...document.querySelectorAll('input[type="password"]')].some((el) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden";
  });
  return { text: text.slice(0, ${SMS_WALL_MAX_TEXT + 1}), password };
})()`;

const originOf = (url: string): string | null => {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
};

/** Is the page an SMS / 2FA code wall on the preview's own address. Never throws. */
export async function findSmsWall(page: Page, baseUrl: string): Promise<boolean> {
  if (page.isClosed()) return false;
  try {
    if (originOf(page.url()) !== originOf(baseUrl)) return false;
    const found = (await page.mainFrame().evaluate(SCAN)) as { text: string; password: boolean };
    return looksLikeSmsWall(found.text, found.password);
  } catch {
    return false;
  }
}

// The texts below go to the model or the PR comment: English.

/** The note sent to the model when the wall is seen (once per page). */
export const SMS_WALL_NOTE =
  "This page waits for a code sent to a phone (SMS) or shown in an authenticator app. Detectline cannot receive SMS or read authenticator apps. " +
  "Reaching this screen usually means the step before it worked; the screen itself is not a bug in the application. " +
  "If the instructions give you the code, use it. Otherwise test everything else you can. " +
  "If the flow cannot go on without the code, call finish and say the flow worked up to the phone verification screen: " +
  "passed=true if the instructions asked for nothing beyond this point, otherwise passed=false; the test is then reported as incomplete, not as a bug.";

/** The summary of a run ending at an SMS / 2FA wall (when no problems were found; the run is unfinished). */
export function smsWallStopSummary(path: string): string {
  return (
    `No problems were found up to the phone verification screen on ${path}. Detectline cannot receive SMS or authenticator codes, so the steps after it could not be tested. ` +
    "The screen is not a bug in the application: to test past it, let preview environments skip phone verification or accept a fixed test code, or give Detectline a test account without two-step verification."
  );
}
