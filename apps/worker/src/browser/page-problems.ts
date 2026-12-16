/**
 * Page errors not visible on screen: uncaught errors in the page's own JavaScript and server errors
 * (HTTP 5xx) from the tested site's own address.
 *
 * Deliberately kept narrow to avoid false alarms:
 * - Only the preview's own origin counts; errors from other sites like ads, analytics or payment
 *   providers aren't in the customer's control.
 * - console.error messages don't count (apps write them often and usually harmlessly).
 * - 4xx responses don't count (they come in normal situations too, like form validation or a signed-out user).
 */
import type { Page, Request } from "playwright";
import type { PageProblem } from "@detectline/shared";

/** The most problems shown to the model per turn and the most kept during the run. */
const MAX_PER_DRAIN = 10;
const MAX_TOTAL = 50;
const MAX_MESSAGE_CHARS = 300;

/** The longest wait for the requests an action started to finish. */
export const SETTLE_TIMEOUT_MS = 2_000;

export interface PageProblemWatcher {
  /**
   * Waits until pending requests to the site's own address finish (at most `timeoutMs`). So a 5xx
   * triggered by an action is attributed to that action; no waiting if there are no pending requests.
   */
  settle(timeoutMs?: number): Promise<void>;
  /** Returns the problems accumulated since the last call and empties the buffer. */
  drain(): PageProblem[];
  /** All problems seen during the run (at most MAX_TOTAL). */
  all(): PageProblem[];
  /**
   * Forgets the problems so far. Only so that opening attempts before the preview was ready (like 503s)
   * don't count as the site's problem (browser/preview-ready.ts).
   */
  reset(): void;
}

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim().slice(0, MAX_MESSAGE_CHARS);

/**
 * Is the error from our site's own code? The preview origin must appear in the stack. Script errors from
 * other origins either arrive in the browser as an uninformative "Script error." or carry their own
 * addresses; neither counts.
 */
export function isOwnScriptError(err: Error, origin: string): boolean {
  return `${err.stack ?? ""}\n${err.message}`.includes(origin);
}

/**
 * Listens at the context level: errors in new tabs the agent or the site opens count too. `page` is
 * only used to reach the context.
 */
export function watchPageProblems(page: Page, siteUrl: string): PageProblemWatcher {
  const context = page.context();
  const origin = new URL(siteUrl).origin;
  const pending: PageProblem[] = [];
  const seen: PageProblem[] = [];
  const keys = new Set<string>();
  const inflight = new Set<Request>();

  const sameOrigin = (url: string) => {
    try {
      return new URL(url).origin === origin;
    } catch {
      return false;
    }
  };
  context.on("request", (req) => {
    if (sameOrigin(req.url())) inflight.add(req);
  });
  context.on("requestfinished", (req) => inflight.delete(req));
  context.on("requestfailed", (req) => inflight.delete(req));

  const add = (p: PageProblem) => {
    // If the same error keeps coming (e.g. code running every second) it counts once
    const key = `${p.kind}|${p.method ?? ""}|${p.path ?? ""}|${p.status ?? ""}|${p.message}`;
    if (keys.has(key) || seen.length >= MAX_TOTAL) return;
    keys.add(key);
    seen.push(p);
    pending.push(p);
  };

  context.on("weberror", (webError) => {
    const err = webError.error();
    if (!isOwnScriptError(err, origin)) return;
    add({ kind: "js_error", message: oneLine(`${err.name}: ${err.message}`) });
  });

  context.on("response", (res) => {
    if (res.status() < 500) return;
    let url: URL;
    try {
      url = new URL(res.url());
    } catch {
      return;
    }
    if (url.origin !== origin) return;
    const method = res.request().method();
    // The query string is dropped: it may carry values like tokens and isn't needed to describe the problem
    add({
      kind: "server_error",
      message: oneLine(`${method} ${url.pathname} returned ${res.status()}`),
      method,
      path: url.pathname.slice(0, MAX_MESSAGE_CHARS),
      status: res.status(),
    });
  });

  return {
    settle: async (timeoutMs = SETTLE_TIMEOUT_MS) => {
      const deadline = Date.now() + timeoutMs;
      while (inflight.size > 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      // A short margin for errors in code running right after the response (e.g. a handler blowing up on a 500)
      if (timeoutMs > 0) await new Promise((r) => setTimeout(r, 50));
    },
    drain: () => pending.splice(0, pending.length).slice(0, MAX_PER_DRAIN),
    all: () => [...seen],
    reset: () => {
      pending.length = 0;
      seen.length = 0;
      keys.clear();
    },
  };
}

/** The text shown to the model (English): problems since the previous action. */
export function describePageProblems(problems: PageProblem[]): string {
  if (problems.length === 0) return "";
  const lines = problems.map((p) =>
    p.kind === "server_error" ? `- Server error: ${p.message}` : `- JavaScript error: ${p.message}`,
  );
  return `Page problems since your last action:\n${lines.join("\n")}`;
}
