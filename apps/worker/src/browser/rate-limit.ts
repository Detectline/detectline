/**
 * The tested site's rate limit (HTTP 429 Too Many Requests).
 *
 * While the agent clicks fast the site may return 429. That's the site's own protection, not an app bug:
 * the worker waits as long as the site asks (Retry-After) and leaves the model a note once ("retry the
 * action, don't count this as a bug"). If the limit persists over several actions in a row or the wait
 * budget runs out, the run stays unfinished as "hit the site's rate limit" (agent/loop.ts).
 *
 * Kept narrow like page-problems.ts: only the preview's own origin counts; 429s from other sites like
 * ads, analytics or payment providers aren't in the customer's control. Only page loads and the app's
 * data requests (document, xhr, fetch) count: 429s on background requests like images, fonts and beacons
 * / pings don't stop the flow, so they don't hold the run and end it as "unfinished at the rate limit".
 */
import type { Page } from "playwright";
import type { RateLimitHit } from "@detectline/shared";

/** Wait when there's no Retry-After or it can't be read. */
export const DEFAULT_RETRY_AFTER_MS = 5_000;
/** The shortest single wait. */
const MIN_WAIT_MS = 1_000;
/** The longest single wait (even if the site asks for longer). */
export const MAX_WAIT_MS = 30_000;
/** The total 429 wait budget for the run. */
export const WAIT_BUDGET_MS = 90_000;
/** The run stops if 429s persist over this many observations in a row. */
export const MAX_RATE_LIMIT_STREAK = 3;
/** No waiting if less than this is left of the run's time limit (leave time to write the summary). */
const DEADLINE_MARGIN_MS = 10_000;

const MAX_HITS = 10;

const COUNTED_TYPES = new Set(["document", "xhr", "fetch"]);

/** Does a 429 on this request type count as a rate limit (Playwright resourceType). */
export const countsTowardRateLimit = (resourceType: string): boolean =>
  COUNTED_TYPES.has(resourceType);
const MAX_PATH_CHARS = 300;

/**
 * The Retry-After header: seconds ("120") or an HTTP date. undefined if it can't be read. A past date
 * becomes 0.
 */
export function parseRetryAfter(
  value: string | null | undefined,
  now = Date.now(),
): number | undefined {
  const v = value?.trim();
  if (!v) return undefined;
  if (/^\d+$/.test(v)) return Number(v) * 1000;
  const at = Date.parse(v);
  if (Number.isNaN(at)) return undefined;
  return Math.max(0, at - now);
}

/**
 * How long to wait: the longest Retry-After of the requests (or the default), capped by the single wait
 * and the remaining budget; 0 (couldn't wait) if the budget ran out or the run's time limit is near.
 */
export function waitFor(
  hits: RateLimitHit[],
  budgetLeftMs: number,
  msToDeadline = Number.POSITIVE_INFINITY,
): number {
  if (hits.length === 0) return 0;
  // "Retry-After: 0" also waits at least a second (otherwise 0 would mean "couldn't wait")
  const asked = Math.max(MIN_WAIT_MS, ...hits.map((h) => h.retryAfterMs ?? DEFAULT_RETRY_AFTER_MS));
  const room = Math.max(0, msToDeadline - DEADLINE_MARGIN_MS);
  return Math.max(0, Math.min(asked, MAX_WAIT_MS, budgetLeftMs, room));
}

export interface RateLimitWatcher {
  /** 429s since the last call (the same method + path once); empties the buffer. */
  drain(): RateLimitHit[];
  /** Forgets the 429s so far (for opening attempts before the preview was ready). */
  reset(): void;
}

/** Listens at the context level: requests in new tabs count too. */
export function watchRateLimit(page: Page, siteUrl: string): RateLimitWatcher {
  const origin = new URL(siteUrl).origin;
  const pending: RateLimitHit[] = [];
  const keys = new Set<string>();

  page.context().on("response", (res) => {
    if (res.status() !== 429) return;
    if (!countsTowardRateLimit(res.request().resourceType())) return;
    let url: URL;
    try {
      url = new URL(res.url());
    } catch {
      return;
    }
    if (url.origin !== origin) return;
    const method = res.request().method();
    // The query string is dropped: it may carry values like tokens
    const path = url.pathname.slice(0, MAX_PATH_CHARS);
    const key = `${method} ${path}`;
    if (keys.has(key) || pending.length >= MAX_HITS) return;
    keys.add(key);
    const retryAfterMs = parseRetryAfter(res.headers()["retry-after"]);
    pending.push({ method, path, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) });
  });

  return {
    drain: () => {
      keys.clear();
      return pending.splice(0, pending.length);
    },
    reset: () => {
      pending.length = 0;
      keys.clear();
    },
  };
}

const hitList = (hits: RateLimitHit[]) =>
  hits
    .slice(0, 3)
    .map((h) => `${h.method} ${h.path}`)
    .join(", ");

/**
 * The note sent to the model (English). The worker's own text, not the site's content. If `waitedMs`
 * is 0 it couldn't wait (the budget or time ran out).
 */
export function rateLimitNote(hits: RateLimitHit[], waitedMs: number): string {
  const waited =
    waitedMs > 0
      ? `Detectline waited ${Math.round(waitedMs / 1000)} s as the site asked.`
      : "Detectline could not wait any longer.";
  return (
    `Detectline note: the site answered HTTP 429 (Too Many Requests) to ${hitList(hits)}. ` +
    `This is the site's rate limit, not a bug in the app. ${waited} ` +
    "If your last action didn't go through, repeat it once and go on more slowly; " +
    "don't report the rate limit as a failure."
  );
}

/**
 * The run's summary when the rate limit persists (English, goes to the PR comment). Problems found come
 * first (the run is failed); without them the test is unfinished.
 */
export function rateLimitStopSummary(path: string, problems: string[] = []): string {
  const stop = `The site's rate limit (HTTP 429 Too Many Requests) kept blocking requests on ${path}, so the test stopped.`;
  if (problems.length > 0) return `Problems found: ${problems.join(" ; ")}. ${stop}`;
  return (
    `The test stopped at the site's rate limit (HTTP 429) on ${path}. No problems were found up to that point. ` +
    "The rate limit is the site's protection, not a bug in the app: Detectline waited as the site asked, but the limit didn't clear. " +
    "To test the rest, raise the rate limit for the preview or allow Detectline's traffic."
  );
}
