import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SecretScrubber, isSensitiveField, scrubSensitiveText } from "./scrub";
import { PersonalDataScrubber } from "./personal";

describe("SecretScrubber", () => {
  it("masks a saved card number written with spaces too, keeps amounts", () => {
    const s = new SecretScrubber();
    s.registerSecret("5528790000000008", "card");
    const out = s.scrub("Kart 5528 7900 0000 0008 ile 1.080,00 TL ödendi");
    assert.ok(!out.includes("5528 7900"));
    assert.ok(out.includes("****0008"));
    assert.ok(out.includes("1.080,00 TL"));
    assert.ok(s.redactionCount > 0);
  });

  it("masks the CVC value in an ARIA snapshot, keeps the coupon code", () => {
    const s = new SecretScrubber();
    const snapshot = [
      '- textbox "CVC": "123"',
      '- textbox "Güvenlik kodu": 456',
      '- textbox "Kupon kodu": TEST10',
    ].join("\n");
    const out = s.scrub(snapshot);
    assert.ok(!/\b(?:123|456)\b/.test(out), out);
    assert.ok(out.includes("TEST10"));
  });

  it("masks tokens, JWTs and URL parameters", () => {
    const out = scrubSensitiveText(
      "Authorization: Bearer abcdefghijklmnop https://x.test/cb?token=secretvalue&page=2 sk-ant-api03-abcdefghijkl",
    );
    assert.ok(!out.includes("abcdefghijklmnop"));
    assert.ok(out.includes("token=[REDACTED_PARAM]"));
    assert.ok(out.includes("page=2"));
    assert.ok(!out.includes("sk-ant-api03"));
  });

  it("recognizes sensitive fill fields, doesn't treat cardholder and coupon as sensitive", () => {
    assert.ok(isSensitiveField("Kart numarası"));
    assert.ok(isSensitiveField("Şifre"));
    assert.ok(isSensitiveField("x", { type: "password" }));
    assert.equal(isSensitiveField("Kart sahibi"), false);
    assert.equal(isSensitiveField("İndirim kodu"), false);
  });
});

describe("PersonalDataScrubber", () => {
  it("masks email, phone and the value typed into a personal field", () => {
    const pii = new PersonalDataScrubber();
    pii.register("Ad Soyad", "Ali Veli");
    const out = pii.scrub(
      "Ali Veli (ali@example.com, 0532 123 45 67) Alişveriş toplamı 1.080,00 TL",
    );
    assert.ok(!out.includes("Ali Veli"));
    assert.ok(out.includes("[REDACTED_EMAIL]"));
    assert.ok(out.includes("[REDACTED_PHONE]"));
    assert.ok(out.includes("Alişveriş"));
    assert.ok(out.includes("1.080,00 TL"));
  });
});
