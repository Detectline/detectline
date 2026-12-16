/**
 * Double submission: caught when the same mutating request (POST, PUT, PATCH, DELETE; same path and body) to
 * the tested site's own address starts twice at most DUPLICATE_WINDOW_MS apart. The typical cause is a click
 * handler bound twice or a submit button that doesn't lock; the user sees it as a double order or double
 * payment. Not visible on screen; shown to the agent like page problems.
 *
 * The window is very narrow to avoid false alarms: the two copies start at the same moment (in the same
 * event loop). Periodic requests (polling) and the page's own retries aren't that close together.
 * sendBeacon (ping) and requests to other sites don't count.
 */
import { createHash } from "node:crypto";
import type { DuplicateRequest } from "@detectline/shared";
import type { BrowserContext, Request } from "playwright";

/** Two identical requests starting within this many milliseconds count as "at the same time". */
export const DUPLICATE_WINDOW_MS = 300;
const MUTATING = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const COUNTED_TYPES = new Set(["fetch", "xhr", "document"]);
const MAX_TOTAL = 10;

export interface DuplicateRequestWatcher {
  /** Double submissions found since the last call; empties the buffer. */
  drain(): DuplicateRequest[];
  /** Ones found during the run (at most MAX_TOTAL). */
  all(): DuplicateRequest[];
  /** Number of mutating requests started so far (to find the submit click). */
  mutations(): number;
  reset(): void;
}

export function watchDuplicateRequests(
  context: BrowserContext,
  siteUrl: string,
): DuplicateRequestWatcher {
  const origin = new URL(siteUrl).origin;
  // Key -> last start time and the copy count at that moment
  const recent = new Map<string, { at: number; count: number; finding?: DuplicateRequest }>();
  const pending: DuplicateRequest[] = [];
  const seen: DuplicateRequest[] = [];
  let mutations = 0;

  const keyOf = (req: Request, path: string) =>
    `${req.method()} ${path} ${createHash("sha256")
      .update(req.postDataBuffer() ?? Buffer.alloc(0))
      .digest("hex")}`;

  context.on("request", (req) => {
    if (!MUTATING.has(req.method()) || !COUNTED_TYPES.has(req.resourceType())) return;
    let url: URL;
    try {
      url = new URL(req.url());
    } catch {
      return;
    }
    if (url.origin !== origin) return;
    mutations += 1;
    const now = Date.now();
    const key = keyOf(req, url.pathname);
    const last = recent.get(key);
    if (!last || now - last.at > DUPLICATE_WINDOW_MS) {
      recent.set(key, { at: now, count: 1 });
      return;
    }
    last.at = now;
    last.count += 1;
    if (last.finding) {
      // A third copy in the same burst: the existing finding's count goes up
      last.finding.count = last.count;
      return;
    }
    if (seen.length >= MAX_TOTAL) return;
    // The query string is dropped: it may carry values like tokens
    last.finding = { method: req.method(), path: url.pathname.slice(0, 500), count: last.count };
    seen.push(last.finding);
    pending.push(last.finding);
  });

  return {
    drain: () => pending.splice(0, pending.length).map((d) => ({ ...d })),
    all: () => seen.map((d) => ({ ...d })),
    mutations: () => mutations,
    reset: () => {
      recent.clear();
      pending.length = 0;
      seen.length = 0;
      mutations = 0;
    },
  };
}

/** The text shown to the model (English). */
export function describeDuplicateRequests(duplicates: DuplicateRequest[]): string {
  if (duplicates.length === 0) return "";
  const lines = duplicates.map(
    (d) => `- ${d.method} ${d.path} was sent ${d.count} times at the same moment`,
  );
  return `Duplicate requests since your last action (one action sent the same request more than once, which can create duplicate orders or charges):\n${lines.join("\n")}`;
}
