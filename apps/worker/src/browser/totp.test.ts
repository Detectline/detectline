/**
 * TOTP generation: RFC 6238 appendix B test vectors (SHA1 / SHA256 / SHA512, 8 digits) and key formats.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseTotpSecret, totpCode, totpRemainingMs, totpSecretValues } from "./totp";

// RFC 6238's ASCII keys, converted to base32
const b32 = (ascii: string) => {
  const A = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const c of Buffer.from(ascii)) bits += c.toString(2).padStart(8, "0");
  let out = "";
  for (let i = 0; i < bits.length; i += 5)
    out += A[parseInt(bits.slice(i, i + 5).padEnd(5, "0"), 2)];
  return out;
};
const SHA1 = b32("12345678901234567890");
const SHA256 = b32("12345678901234567890123456789012");
const SHA512 = b32("1234567890123456789012345678901234567890123456789012345678901234");

const VECTORS: Array<[number, string, string, string]> = [
  [59, "94287082", "46119246", "90693936"],
  [1111111109, "07081804", "68084774", "25091201"],
  [1111111111, "14050471", "67062674", "99943326"],
  [1234567890, "89005924", "91819424", "93441116"],
  [2000000000, "69279037", "90698825", "38618901"],
  [20000000000, "65353130", "77737706", "47863826"],
];

describe("totpCode", () => {
  it("RFC 6238 test vectors", () => {
    for (const [t, s1, s256, s512] of VECTORS) {
      const at = t * 1000;
      const uri = (secret: string, alg: string) =>
        `otpauth://totp/Shop:qa?secret=${secret}&digits=8&algorithm=${alg}`;
      assert.equal(totpCode(parseTotpSecret(uri(SHA1, "SHA1"))!, at), s1, `sha1 ${t}`);
      assert.equal(totpCode(parseTotpSecret(uri(SHA256, "SHA256"))!, at), s256, `sha256 ${t}`);
      assert.equal(totpCode(parseTotpSecret(uri(SHA512, "SHA512"))!, at), s512, `sha512 ${t}`);
    }
  });

  it("plain base32: default 6 digits, 30 s; spaces and lowercase accepted", () => {
    const p = parseTotpSecret(SHA1.toLowerCase().replace(/(.{4})/g, "$1 "))!;
    assert.equal(p.digits, 6);
    assert.equal(p.period, 30);
    assert.equal(totpCode(p, 59_000), "287082");
    assert.equal(totpRemainingMs(p, 59_000), 1_000);
  });

  it("invalid keys are rejected", () => {
    assert.equal(parseTotpSecret(""), null);
    assert.equal(parseTotpSecret("not base32!"), null);
    assert.equal(parseTotpSecret("otpauth://hotp/x?secret=" + SHA1), null);
    assert.equal(parseTotpSecret(`otpauth://totp/x?secret=${SHA1}&algorithm=MD5`), null);
    assert.equal(parseTotpSecret(`otpauth://totp/x?secret=${SHA1}&digits=4`), null);
  });

  it("values to mask include the key in the otpauth URL too", () => {
    assert.deepEqual(totpSecretValues(`otpauth://totp/x?secret=${SHA1}`), [
      `otpauth://totp/x?secret=${SHA1}`,
      SHA1,
    ]);
    assert.deepEqual(totpSecretValues(SHA1), [SHA1]);
  });
});
