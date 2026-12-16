import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { badgeStateOf, badgeSvg } from "./svg";

describe("README badge SVG", () => {
  it("badge status from the run status", () => {
    assert.equal(badgeStateOf("passed"), "passing");
    assert.equal(badgeStateOf("failed"), "failing");
    assert.equal(badgeStateOf("error"), "error");
    assert.equal(badgeStateOf("incomplete"), "incomplete");
    assert.equal(badgeStateOf(null), "no tests");
    assert.equal(badgeStateOf("cancelled"), "no tests");
  });

  it("a valid, accessible SVG; width depends on the text", () => {
    for (const s of [
      "passing",
      "failing",
      "incomplete",
      "error",
      "no tests",
      "not found",
    ] as const) {
      const svg = badgeSvg(s);
      assert.match(
        svg,
        /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" width="\d+" height="20" role="img"/,
      );
      assert.match(svg, new RegExp(`aria-label="detectline: ${s}"`));
      assert.match(svg, new RegExp(`<title>detectline: ${s}</title>`));
      assert.doesNotMatch(svg, /<script|href=/);
    }
    const w = (s: string) => Number(/width="(\d+)"/.exec(s)![1]);
    assert.ok(w(badgeSvg("failing")) > w(badgeSvg("error")));
    assert.match(badgeSvg("passing"), /fill="#2b8a3e"/);
    assert.match(badgeSvg("failing"), /fill="#c92a2a"/);
  });
});
