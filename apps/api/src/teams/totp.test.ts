import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { totpCode, verifyTotp } from "./totp";

// RFC 6238 appendix B: SHA-1 key "12345678901234567890", the last 6 of the 8 digits
const KEY = Buffer.from("12345678901234567890", "ascii");

describe("TOTP verification", () => {
  it("RFC 6238 test vectors", () => {
    assert.equal(totpCode(KEY, 59_000), "287082");
    assert.equal(totpCode(KEY, 1111111109_000), "081804");
    assert.equal(totpCode(KEY, 1234567890_000), "005924");
  });

  it("±30 s is accepted, older and malformed codes are rejected", () => {
    const now = 1234567890_000;
    assert.ok(verifyTotp(KEY, totpCode(KEY, now), now));
    assert.ok(verifyTotp(KEY, totpCode(KEY, now - 30_000), now));
    assert.ok(verifyTotp(KEY, totpCode(KEY, now + 30_000), now));
    assert.ok(!verifyTotp(KEY, totpCode(KEY, now - 90_000), now));
    assert.ok(!verifyTotp(KEY, "12345", now));
    assert.ok(!verifyTotp(KEY, "abcdef", now));
  });
});
