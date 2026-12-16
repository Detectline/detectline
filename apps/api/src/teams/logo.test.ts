import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { LOGO_MAX_BYTES, logoUrl, parseLogo } from "./logo";

const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]);
const url = (type: string, b: Buffer) => `data:${type};base64,${b.toString("base64")}`;

describe("team logo", () => {
  it("PNG, JPEG and WebP are accepted", () => {
    assert.deepEqual(parseLogo(url("image/png", PNG)), {
      type: "image/png",
      base64: PNG.toString("base64"),
    });
    assert.ok(!("error" in parseLogo(url("image/jpeg", Buffer.from([0xff, 0xd8, 0xff, 0xe0])))));
    const webp = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBPVP8 ")]);
    assert.ok(!("error" in parseLogo(url("image/webp", webp))));
  });

  it("SVG, mismatched content and broken data URLs are rejected", () => {
    const svg = Buffer.from("<svg onload=alert(1)>");
    assert.deepEqual(parseLogo(url("image/svg+xml", svg)), { error: "logo_type" });
    assert.deepEqual(parseLogo(url("image/png", svg)), { error: "logo_type" });
    assert.deepEqual(parseLogo("https://example.com/a.png"), { error: "logo_type" });
    assert.deepEqual(parseLogo("data:image/png;base64,"), { error: "logo_type" });
  });

  it("a too-large image is rejected", () => {
    const big = Buffer.concat([PNG, Buffer.alloc(LOGO_MAX_BYTES)]);
    assert.deepEqual(parseLogo(url("image/png", big)), { error: "logo_size" });
  });

  it("the URL changes when the logo changes; null without a logo", () => {
    assert.equal(logoUrl("t1", null), null);
    assert.equal(logoUrl("t1", new Date(5)), "/api/me/teams/t1/logo?v=5");
  });
});
