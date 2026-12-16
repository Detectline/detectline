import assert from "node:assert/strict";
import { describe, it } from "node:test";

for (const [k, v] of Object.entries({
  DATABASE_URL: "postgres://localhost:5432/unused",
  REDIS_URL: "redis://localhost:6379",
  INTERNAL_API_TOKEN: "test",
  BETTER_AUTH_SECRET: "x".repeat(32),
}))
  process.env[k] ??= v;
const { computeFlaky } = await import("./flaky");
const { renderResultComment } = await import("../github/run-report");

const total = (ok: boolean) => ({
  index: 3,
  action: "check_amount",
  input: { label: "Total", formula: "a+b" },
  detail: ok ? "ok" : "Error: expected 90.00, page shows 100.00",
  ok,
  page: "/cart?x=1",
});
const text = (ok: boolean) => ({
  index: 4,
  action: "assert_text",
  input: { text: "Order placed" },
  detail: ok ? "ok" : "Error: missing",
  ok,
  page: "/done",
});
const run = (i: number, steps: unknown[], device = "desktop") => ({
  id: `r${i}`,
  device,
  at: new Date(Date.UTC(2026, 10, i)),
  steps: steps as never,
});

describe("flaky checks", () => {
  it("a check that passed → failed → passed is flaky; one always failing or broken once isn't", () => {
    const flaky = computeFlaky([
      run(1, [total(true), text(true)]),
      run(2, [total(false), text(true)]),
      run(3, [total(true), text(false)]),
      run(4, [total(false), text(false)]),
    ]);
    assert.equal(flaky.length, 1);
    assert.deepEqual(
      { ...flaky[0], lastAt: undefined },
      {
        key: "desktop|check_amount|total|/cart",
        check: "check_amount",
        target: "Total",
        page: "/cart",
        device: "desktop",
        passed: 2,
        failed: 2,
        flips: 3,
        lastRunId: "r4",
        lastFailedRunId: "r4",
        lastAt: undefined,
      },
    );
  });

  it("devices are counted separately; ordered by date", () => {
    const flaky = computeFlaky([
      run(3, [total(true)]),
      run(1, [total(true)]),
      run(2, [total(false)], "galaxy_s24"),
      run(4, [total(false)], "galaxy_s24"),
    ]);
    assert.equal(flaky.length, 0);
  });

  it("the PR comment points out a failing flaky check", () => {
    const body = renderResultComment(
      {
        id: "11111111-1111-4111-8111-111111111111",
        status: "failed",
        baseUrl: "https://shop.test",
        flowName: "Checkout",
        headSha: "abcdef1",
        steps: [],
        summary: "Total is wrong.",
        device: "desktop",
        costUsd: null,
        reservedUsd: null,
        durationMs: null,
        modelTier: "haiku",
      } as never,
      "failure",
      0.4,
      [],
      [],
      [{ target: "Total", page: "/cart", passed: 2, failed: 2 }],
    );
    assert.match(body, /〰️ \*\*Flaky:\*\*/);
    assert.match(body, /- Total on `\/cart` \(passed 2, failed 2 in the last 30 days\)/);
  });
});
