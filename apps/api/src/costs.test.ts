import assert from "node:assert/strict";
import { describe, it } from "node:test";

// costs.ts reads env: placeholder values (no database connection is made)
for (const [k, v] of Object.entries({
  DATABASE_URL: "postgres://localhost:5432/unused",
  REDIS_URL: "redis://localhost:6379",
  INTERNAL_API_TOKEN: "test",
  BETTER_AUTH_SECRET: "x".repeat(32),
}))
  process.env[k] ??= v;
const { estimateFor, estimateFromHistory, modelBudgetFor } = await import("./costs");
const { env } = await import("./env");

describe("estimateFromHistory", () => {
  it("needs at least 5 tests with a cost", () => {
    assert.equal(estimateFromHistory([0.02, 0.02, 0.02, 0.02]), null);
    assert.equal(estimateFromHistory([0.02, 0.02, 0.02, 0.02, 0]), null);
  });

  it("90th percentile plus 25%, rounded up to the cent", () => {
    // 10 tests: p90 is the 9th value (0.30) -> 0.375 -> 0.38
    const costs = [0.1, 0.12, 0.14, 0.16, 0.18, 0.2, 0.22, 0.26, 0.3, 0.6];
    assert.equal(estimateFromHistory(costs), 0.38);
  });

  it("never above the per-test budget", () => {
    assert.equal(estimateFromHistory([5, 5, 5, 5, 5]), env.maxRunCostUsd);
    assert.equal(modelBudgetFor(), env.maxRunCostUsd);
  });

  it("the default estimate scales with the model's price", () => {
    assert.ok(estimateFor("opus") > estimateFor("haiku"));
    assert.ok(estimateFor("opus") <= env.maxRunCostUsd);
  });
});
