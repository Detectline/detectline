/**
 * Counter of the api's 500 responses (for monitor.ts's api_errors alert). In memory, the last
 * 10 minutes; no dependencies, so it's safe to call from the error handler.
 */
import type { Problem } from "./monitor";

export const API_ERROR_THRESHOLD = 5;

// The api's 500 responses: timestamp and short message (the last 10 minutes kept in memory)
const API_ERROR_WINDOW_MS = 10 * 60 * 1000;
const apiErrors: { at: number; message: string }[] = [];

/** Called by index.ts's error handler on every 500. */
export function recordApiError(err: unknown, now = Date.now()): void {
  const message = err instanceof Error ? err.message : String(err);
  apiErrors.push({ at: now, message: message.slice(0, 300) });
  while (apiErrors.length && apiErrors[0]!.at < now - API_ERROR_WINDOW_MS) apiErrors.shift();
  if (apiErrors.length > 200) apiErrors.splice(0, apiErrors.length - 200);
}

export function apiErrorProblem(now = Date.now()): Problem | null {
  const recent = apiErrors.filter((e) => e.at >= now - API_ERROR_WINDOW_MS);
  if (recent.length < API_ERROR_THRESHOLD) return null;
  return {
    kind: "api_errors",
    message: `The api returned ${recent.length} internal errors (500) in the last 10 minutes. Last one: ${recent[recent.length - 1]!.message}`,
  };
}
