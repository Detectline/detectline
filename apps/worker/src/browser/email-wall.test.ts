/**
 * Email wall detection: "check your inbox" screens are recognized; pages with a password field, long pages
 * and ordinary text don't count.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { EMAIL_WALL_MAX_TEXT, emailWallStopSummary, looksLikeEmailWall } from "./email-wall";

describe("looksLikeEmailWall", () => {
  it("English and Turkish walls are recognized", () => {
    for (const text of [
      "Check your email\nWe sent a confirmation link to j***@example.com.",
      "Almost there! Please verify your email address to continue. Resend email",
      "We've sent you a magic link. Open it on this device to sign in.",
      "Verification email sent. Didn't get it? Resend",
      "Confirm your account\nClick the link in the message we emailed you.",
      "E-postanı kontrol et\nHesabını doğrulamak için gönderdiğimiz bağlantıya tıkla.",
      "Lütfen gelen kutunuzu kontrol edin.",
      "Doğrulama bağlantısı e-posta adresinize gönderildi.",
      "Kayıt tamamlandı. Hesabınızı etkinleştirmek için e-postanızdaki linke tıklayın.",
    ]) {
      assert.equal(looksLikeEmailWall(text, false), true, text);
    }
  });

  it("pages that aren't walls don't count", () => {
    for (const text of [
      "Sign up\nEmail\nPassword\nCreate account",
      "Your order has been placed. Thank you!",
      "Forgot your password? Enter your email and we'll send you a link.",
      "Contact us: send us an email and we will reply within a day.",
      "Siparişiniz alındı. Teşekkür ederiz!",
      "",
    ]) {
      assert.equal(looksLikeEmailWall(text, false), false, text);
    }
  });

  it("doesn't count with a password field or on a long page", () => {
    assert.equal(looksLikeEmailWall("Sign in. Please verify your email first.", true), false);
    const faq = `Check your email for the receipt. ${"Lorem ipsum dolor sit amet. ".repeat(200)}`;
    assert.ok(faq.length > EMAIL_WALL_MAX_TEXT);
    assert.equal(looksLikeEmailWall(faq, false), false);
  });
});

describe("emailWallStopSummary", () => {
  it("no problems up to here, the rest couldn't be tested", () => {
    assert.match(
      emailWallStopSummary("/signup/check-email"),
      /^No problems were found up to the email confirmation screen on \/signup\/check-email\..*not a bug.*already confirmed\.$/,
    );
  });
});
