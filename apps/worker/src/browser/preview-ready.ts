/**
 * The run's first open: if the preview isn't ready yet it's retried at short intervals.
 *
 * If the preview was cold-starting, returning 503/504 or the new deployment hadn't propagated yet, the
 * agent started testing an error page: either failed with "the site doesn't open" (a false alarm not
 * caused by the PR) or wasted steps and tokens. On a connection error the run ended with a raw
 * Playwright message.
 *
 * Retried: connection errors (refused, reset, empty response, timeout, name not resolving yet), HTTP 5xx
 * and Vercel's DEPLOYMENT_NOT_FOUND response. Not retried: our own SSRF block (an immediate clear error)
 * and other 4xx (may be a real bug or a page behind sign-in; the run continues as before).
 *
 * If it never opens, PreviewNotReadyError: the run ends as `error` without ever calling the model.
 */
import type { Page } from "playwright";

/** Wait between attempts (ms); the last value repeats. */
export const PREVIEW_RETRY_DELAYS_MS = [2_000, 4_000, 8_000];
/** The minimum and maximum time given to a single open during retries. */
const MIN_ATTEMPT_TIMEOUT_MS = 5_000;
const MAX_ATTEMPT_TIMEOUT_MS = 30_000;

/** An error with a clear message (English) that ends the run as `error`, for the model and the PR. */
export class PreviewNotReadyError extends Error {
  override name = "PreviewNotReadyError";
}

export interface OpenFirstPageOptions {
  /** Total wait time; 0: no retries (the old behavior). */
  timeoutMs: number;
  /** Right before a retry (the previous attempt's page problems are forgotten here). */
  beforeRetry?: () => void;
  log?: (message: string) => void;
  sleep?: (ms: number) => Promise<void>;
}

type Verdict =
  { kind: "ready" } | { kind: "retry"; reason: string } | { kind: "fatal"; message: string };

/** The short code in a connection error's text (like net::ERR_CONNECTION_REFUSED) or a timeout. */
function networkReason(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  const code = msg.match(/net::ERR_[A-Z_]+/)?.[0];
  if (code) return code;
  if (/timeout/i.test(msg)) return "no answer (timeout)";
  return "no answer";
}

async function attempt(page: Page, url: string, timeout?: number): Promise<Verdict> {
  let res;
  try {
    res = await page.goto(url, timeout ? { timeout } : {});
  } catch (err) {
    const reason = networkReason(err);
    // After an open fails, Chromium moves to its own error page (chrome-error://); a new open made before
    // that finishes is cut off with "interrupted by another navigation"
    await page.waitForURL(/^chrome-error:/, { timeout: 3_000 }).catch(() => {});
    await page.waitForLoadState("load", { timeout: 3_000 }).catch(() => {});
    // Our own request check (private network, metadata address): waiting doesn't change anything
    if (reason === "net::ERR_BLOCKED_BY_CLIENT") {
      return {
        kind: "fatal",
        message: `Detectline can't open this address (${url}): it points to a private or blocked network.`,
      };
    }
    return { kind: "retry", reason };
  }
  if (!res) return { kind: "ready" };
  const status = res.status();
  const vercelError = res.headers()["x-vercel-error"];
  if (status >= 500) {
    return { kind: "retry", reason: `HTTP ${status}${vercelError ? ` ${vercelError}` : ""}` };
  }
  if (vercelError === "DEPLOYMENT_NOT_FOUND") {
    return { kind: "retry", reason: `HTTP ${status} DEPLOYMENT_NOT_FOUND` };
  }
  return { kind: "ready" };
}

/**
 * Opens the run's first page. Returns when ready (with how many attempts it took); throws
 * PreviewNotReadyError if it never opens. With `timeoutMs` 0 a single open is made (the old behavior).
 */
export async function openFirstPage(
  page: Page,
  url: string,
  opts: OpenFirstPageOptions,
): Promise<{ attempts: number }> {
  if (opts.timeoutMs <= 0) {
    await page.goto(url);
    return { attempts: 1 };
  }
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const started = Date.now();
  const deadline = started + opts.timeoutMs;
  let attempts = 0;
  let lastReason = "";
  for (;;) {
    attempts += 1;
    // The first open uses the page's own time limit; retries are fitted into the remaining time
    const timeout =
      attempts === 1
        ? undefined
        : Math.min(MAX_ATTEMPT_TIMEOUT_MS, Math.max(MIN_ATTEMPT_TIMEOUT_MS, deadline - Date.now()));
    const verdict = await attempt(page, url, timeout);
    if (verdict.kind === "ready") return { attempts };
    if (verdict.kind === "fatal") throw new PreviewNotReadyError(verdict.message);
    lastReason = verdict.reason;
    const wait =
      PREVIEW_RETRY_DELAYS_MS[Math.min(attempts - 1, PREVIEW_RETRY_DELAYS_MS.length - 1)]!;
    if (Date.now() + wait >= deadline) break;
    opts.log?.(`preview not ready (${lastReason}); retrying in ${wait / 1000} s`
);
    await sleep(wait);
    opts.beforeRetry?.();
  }
  const seconds = Math.max(1, Math.round((Date.now() - started) / 1000));
  throw new PreviewNotReadyError(
    `The preview did not respond within ${seconds} s (last answer: ${lastReason}). ` +
      "Detectline did not test it; run the test again when the preview is up.",
  );
}
