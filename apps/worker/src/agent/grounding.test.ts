import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PageLog, pathOf } from "./grounding";

describe("PageLog.ground", () => {
  const log = new PageLog();
  log.record(
    0,
    "http://shop.test/s/x/",
    '- paragraph: Use code TEST10 for 10% off your subtotal.\n- link "Cart"',
  );
  log.record(
    3,
    "http://shop.test/s/x/cart?step=2",
    '- paragraph: "Shipping: $5.90"\n- strong: "Total: $59.90"',
  );

  it("links a quote found on the page to the address and step (case, quotes and spacing don't matter)", () => {
    const { grounded, dropped } = log.ground([
      { fact: "TEST10 takes 10% off the subtotal", evidence: "use code  TEST10 for 10% off" },
      { fact: "Shipping is $5.90", evidence: "Shipping: $5.90" },
    ]);
    assert.equal(dropped, 0);
    assert.deepEqual(
      grounded.map((g) => [g.url, g.step]),
      [
        ["/s/x/", 0],
        ["/s/x/cart?step=2", 3],
      ],
    );
  });

  it("looks for lines joined with ' / ' on the same page", () => {
    const ok = log.ground([{ fact: "Cart totals", evidence: "Shipping: $5.90 / Total: $59.90" }]);
    assert.equal(ok.grounded[0]?.url, "/s/x/cart?step=2");
    // Not accepted if the parts are on different pages
    const mixed = log.ground([{ fact: "Mixed", evidence: "TEST10 for 10% off / Total: $59.90" }]);
    assert.equal(mixed.dropped, 1);
  });

  it("drops a quote not on the page or too short", () => {
    const { grounded, dropped } = log.ground([
      { fact: "Free shipping over $50", evidence: "Free shipping over $50" },
      { fact: "Something", evidence: "TE" },
      { fact: "No evidence", evidence: "" },
    ]);
    assert.equal(grounded.length, 0);
    assert.equal(dropped, 3);
  });

  it("pathOf drops the origin", () => {
    assert.equal(pathOf("https://a.vercel.app/cart?x=1"), "/cart?x=1");
  });
});
