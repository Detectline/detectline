import assert from "node:assert/strict";
import { describe, it } from "node:test";

// run-report reads env: placeholder values for the test (no database connection)
for (const [k, v] of Object.entries({
  DATABASE_URL: "postgres://localhost:5432/unused",
  REDIS_URL: "redis://localhost:6379",
  INTERNAL_API_TOKEN: "test",
  BETTER_AUTH_SECRET: "x".repeat(32),
}))
  process.env[k] ??= v;
const { reproductionLine } = await import("./run-report");

const base = {
  checks: [],
  pageProblems: { original: 0, seenAgain: 0 },
  replayedSteps: 5,
  durationMs: 4000,
};

describe("reproductionLine", () => {
  it("writes a line for confirmed, partly confirmed and not reproduced problems", () => {
    assert.match(reproductionLine({ ...base, status: "reproduced" })!, /Confirmed/);
    assert.match(
      reproductionLine({
        ...base,
        status: "partial",
        checks: [
          { step: 3, action: "check_amount", failedAgain: true },
          { step: 5, action: "assert_text", failedAgain: false },
        ],
        pageProblems: { original: 2, seenAgain: 0 },
      })!,
      /1 of 3 problems showed up again/,
    );
    assert.match(reproductionLine({ ...base, status: "not_reproduced" })!, /intermittent/);
    // Visual findings count too
    assert.match(
      reproductionLine({
        ...base,
        status: "partial",
        visualFindings: { original: 2, seenAgain: 1 },
      })!,
      /1 of 2 problems showed up again/,
    );
  });

  it("no line for an inconclusive or untried reproduction", () => {
    assert.equal(
      reproductionLine({ ...base, status: "inconclusive", reason: "no_evidence" }),
      null,
    );
    assert.equal(reproductionLine(null), null);
  });
});
