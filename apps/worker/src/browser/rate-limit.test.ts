import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  countsTowardRateLimit,
  DEFAULT_RETRY_AFTER_MS,
  MAX_WAIT_MS,
  parseRetryAfter,
  rateLimitNote,
  rateLimitStopSummary,
  waitFor,
} from "./rate-limit";

describe("rate limit (429)", () => {
  it("Retry-After: seconds or an HTTP date; absent if unreadable", () => {
    assert.equal(parseRetryAfter("3"), 3000);
    assert.equal(parseRetryAfter(" 0 "), 0);
    const now = Date.parse("2026-11-29T10:00:00Z");
    assert.equal(parseRetryAfter("Sun, 29 Nov 2026 10:00:07 GMT", now), 7000);
    assert.equal(parseRetryAfter("Sun, 29 Nov 2026 09:00:00 GMT", now), 0);
    assert.equal(parseRetryAfter("soon"), undefined);
    assert.equal(parseRetryAfter(""), undefined);
    assert.equal(parseRetryAfter(null), undefined);
  });

  it("the wait: the longest request, the single wait, the budget and the time limit", () => {
    const hit = (retryAfterMs?: number) => ({
      method: "POST",
      path: "/api/cart",
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    });
    assert.equal(waitFor([], 90_000), 0);
    assert.equal(waitFor([hit(2000), hit(4000)], 90_000), 4000);
    assert.equal(waitFor([hit()], 90_000), DEFAULT_RETRY_AFTER_MS);
    // "Retry-After: 0" also waits at least a second
    assert.equal(waitFor([hit(0)], 90_000), 1000);
    assert.equal(waitFor([hit(600_000)], 90_000), MAX_WAIT_MS);
    assert.equal(waitFor([hit(4000)], 1500), 1500);
    // The budget ran out or the run's time is low: can't wait
    assert.equal(waitFor([hit(4000)], 0), 0);
    assert.equal(waitFor([hit(4000)], 90_000, 8000), 0);
    assert.equal(waitFor([hit(4000)], 90_000, 12_000), 2000);
  });

  it("the note to the model and the stop summary don't blame the site", () => {
    const hits = [{ method: "POST", path: "/api/cart" }];
    const note = rateLimitNote(hits, 3000);
    assert.match(note, /HTTP 429 \(Too Many Requests\) to POST \/api\/cart/);
    assert.match(note, /not a bug in the app\. Detectline waited 3 s/);
    assert.match(note, /don't report the rate limit as a failure/);
    assert.match(rateLimitNote(hits, 0), /could not wait any longer/);

    const stop = rateLimitStopSummary("/api/cart");
    assert.match(stop, /^The test stopped at the site's rate limit \(HTTP 429\) on \/api\/cart\./);
    assert.match(stop, /not a bug in the app/);
    assert.doesNotMatch(stop, /charged/);
    assert.match(
      rateLimitStopSummary("/api/cart", ["Total is wrong"]),
      /^Problems found: Total is wrong\. The site's rate limit/,
    );
  });

  it("only page and data requests count; images, fonts and pings don't", () => {
    for (const t of ["document", "xhr", "fetch"]) assert.equal(countsTowardRateLimit(t), true, t);
    for (const t of ["image", "font", "stylesheet", "ping", "media", "script"]) {
      assert.equal(countsTowardRateLimit(t), false, t);
    }
  });
});
