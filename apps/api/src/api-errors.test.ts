import assert from "node:assert/strict";
import { describe, it } from "node:test";

// monitor reads env: placeholder values for the test (no database connection)
for (const [k, v] of Object.entries({
  DATABASE_URL: "postgres://localhost:5432/unused",
  REDIS_URL: "redis://localhost:6379",
  INTERNAL_API_TOKEN: "test",
  BETTER_AUTH_SECRET: "x".repeat(32),
}))
  process.env[k] ??= v;
const { API_ERROR_THRESHOLD, apiErrorProblem, recordApiError } = await import("./api-errors");

describe("api error counter", () => {
  it("counts a problem at the threshold of 500s in 10 minutes and forgets old ones", () => {
    const t0 = 1_000_000_000;
    for (let i = 0; i < API_ERROR_THRESHOLD - 1; i++) recordApiError(new Error(`e${i}`), t0);
    assert.equal(apiErrorProblem(t0), null);
    recordApiError(new Error("db down"), t0 + 1000);
    assert.match(apiErrorProblem(t0 + 1000)!.message, /5 internal errors .* Last one: db down/);
    // After 11 minutes the window is empty
    assert.equal(apiErrorProblem(t0 + 11 * 60 * 1000), null);
  });
});
