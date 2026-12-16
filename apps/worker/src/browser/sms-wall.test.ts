/**
 * SMS / 2FA code wall detection: "enter the code we sent to your phone", two-step verification and
 * authenticator screens are recognized; forms with phone and discount code fields, codes sent by email,
 * pages with a password field and long pages don't count.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SMS_WALL_MAX_TEXT, looksLikeSmsWall, smsWallStopSummary } from "./sms-wall";

describe("looksLikeSmsWall", () => {
  it("English and Turkish code screens are recognized", () => {
    for (const text of [
      "Enter the 6-digit code we sent to +1 *** *** 1234",
      "We texted a verification code to your phone. Enter it below.",
      "Two-factor authentication\nEnter the code from your authenticator app.",
      "2-step verification: enter the security code sent by SMS",
      "Check your phone. We've sent a code to +90 5** *** ** 12.",
      "Telefonunuza gönderdiğimiz doğrulama kodunu girin.",
      "SMS ile gönderilen 6 haneli kodu girin",
      "İki adımlı doğrulama\nDoğrulama kodunu girin",
      "Cep telefonunuza gelen onay kodunu yazın.",
    ]) {
      assert.equal(looksLikeSmsWall(text, false), true, text);
    }
  });

  it("pages that aren't code screens don't count", () => {
    for (const text of [
      "Sign up\nEnter your phone number\nPromo code\nCreate account",
      "We sent a verification code to j***@example.com. Check your inbox.",
      "Call us on our phone line. Use discount code SAVE10 at checkout.",
      "Your order has been placed. We will text you when it ships.",
      "Siparişiniz alındı. Kargo takip kodu SMS ile gönderilecek.",
      "Telefon numaranız\nİndirim kodu\nKayıt ol",
      "",
    ]) {
      assert.equal(looksLikeSmsWall(text, false), false, text);
    }
  });

  it("doesn't count with a password field or on a long page", () => {
    assert.equal(looksLikeSmsWall("Enter the code we sent to your phone.", true), false);
    const faq = `Enter the code we sent to your phone. ${"Lorem ipsum dolor sit amet. ".repeat(200)}`;
    assert.ok(faq.length > SMS_WALL_MAX_TEXT);
    assert.equal(looksLikeSmsWall(faq, false), false);
  });
});

describe("smsWallStopSummary", () => {
  it("no problems up to here, the rest couldn't be tested", () => {
    const s = smsWallStopSummary("/verify-phone");
    assert.match(
      s,
      /^No problems were found up to the phone verification screen on \/verify-phone\..*not a bug.*two-step verification\.$/,
    );
    assert.doesNotMatch(s, /charged/);
  });
});
