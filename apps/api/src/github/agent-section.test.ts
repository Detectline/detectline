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
const { agentSection, checkText } = await import("./run-report");

type Run = Parameters<typeof agentSection>[0];
const run = {
  id: "0b6f2c1e-1111-4222-8333-444455556666",
  status: "failed",
  baseUrl: "https://shop-git-fix.vercel.app",
  flowName: "Preview check",
  headSha: "abcdef1234567890",
  device: "desktop",
  prNumber: 12,
  summary: "The cart total ignores the discount.",
  steps: [
    { index: 0, action: "goto", input: { url: "/" }, detail: "ok", ok: true, page: "/" },
    {
      index: 1,
      action: "fill_credential",
      input: { account: "buyer", field: "password", name: "Password" },
      detail: "ok",
      ok: true,
      page: "/login",
    },
    {
      index: 2,
      action: "check_amount",
      input: { label: "Total", formula: "subtotal - discount" },
      detail: "Error: expected 90.00, page shows 100.00",
      ok: false,
      page: "/cart",
    },
    {
      index: 3,
      action: "finish",
      input: {},
      detail: "The cart total ignores the discount.",
      ok: false,
    },
  ],
} as unknown as Run;

describe("section for coding agents", () => {
  it("writes the failed check, the steps and a runnable test", () => {
    const s = agentSection(run)!;
    assert.match(s, /^## For coding agents/);
    assert.match(s, /- Preview: https:\/\/shop-git-fix\.vercel\.app/);
    assert.match(s, /- Commit: abcdef1234567890/);
    assert.match(
      s,
      /- Step 2 on `\/cart`: Check "Total" = subtotal - discount\. Result: expected 90\.00, page shows 100\.00/,
    );
    assert.match(s, /- Step 2: FAILED: Check "Total"/);
    assert.match(s, /npx playwright test detectline-0b6f2c1e\.spec\.ts/);
    assert.match(s, /`````ts\n\/\/ @ts-nocheck/);
    // The password isn't written into the test, it's read from an environment variable
    assert.doesNotMatch(s, /password-123/);
  });

  it("no section for a passing or unfinished run", () => {
    assert.equal(agentSection({ ...run, status: "passed" }), null);
    assert.equal(agentSection({ ...run, status: "error" }), null);
    assert.equal(agentSection({ ...run, steps: [] }), null);
  });

  it("the test is skipped without room, the section too without any; the check text stays under the limit", () => {
    const short = agentSection(run, 1_500)!;
    assert.match(short, /too long to include here/);
    assert.doesNotMatch(short, /`````ts/);
    assert.equal(agentSection(run, 100), null);
    const text = checkText(run, "<!-- x -->\n### Detectline\n" + "a".repeat(70_000));
    assert.ok(text.length <= 65_000);
    assert.match(
      checkText(run, "<!-- x -->\n### Detectline\nHuman part"),
      /^Human part\n\n## For coding agents/,
    );
  });
});
