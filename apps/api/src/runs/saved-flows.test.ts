import assert from "node:assert/strict";
import { describe, it } from "node:test";

for (const [k, v] of Object.entries({
  DATABASE_URL: "postgres://localhost:5432/unused",
  REDIS_URL: "redis://localhost:6379",
  INTERNAL_API_TOKEN: "test",
  BETTER_AUTH_SECRET: "x".repeat(32),
}))
  process.env[k] ??= v;
const { FLOW_NAME_RE, flowInstructions, matchFlow, nameKey } = await import("./saved-flows");

const flows = [
  { name: "Checkout", nameKey: "checkout", instructions: "Buy something." },
  { name: "Checkout guest", nameKey: "checkout guest", instructions: "Buy as a guest." },
  { name: "Sign up", nameKey: "sign up", instructions: "Create an account." },
];

describe("saved flows", () => {
  it("the name matches alone or as 'name: extra'; free-form instructions don't match", () => {
    assert.equal(matchFlow(flows, "checkout")?.flow.name, "Checkout");
    assert.equal(matchFlow(flows, "  CHECKOUT. ")?.flow.name, "Checkout");
    assert.equal(matchFlow(flows, "sign   up")?.flow.name, "Sign up");
    assert.equal(matchFlow(flows, "checkout guest")?.flow.name, "Checkout guest", "longest first");
    assert.deepEqual(matchFlow(flows, "Checkout: also try SPRING10"), {
      flow: flows[0],
      extra: "also try SPRING10",
    });
    assert.equal(matchFlow(flows, "check the checkout total"), null);
    assert.equal(matchFlow(flows, "checkout the new banner"), null);
    assert.equal(matchFlow([], "checkout"), null);
  });

  it("extra instructions are appended to the flow; name rules", () => {
    assert.equal(flowInstructions(flows[0]!), "Buy something.");
    assert.equal(
      flowInstructions(flows[0]!, "use SPRING10"),
      "Buy something.\n\nAlso: use SPRING10",
    );
    assert.equal(nameKey("  Sign   UP "), "sign up");
    assert.ok(FLOW_NAME_RE.test("Ödeme akışı"));
    assert.ok(!FLOW_NAME_RE.test("-bad"));
    assert.ok(!FLOW_NAME_RE.test("x".repeat(41)));
  });
});
