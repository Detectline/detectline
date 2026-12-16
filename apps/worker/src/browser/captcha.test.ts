/**
 * CAPTCHA detection: the kind and whether it blocks, from the frame address; invisible ones don't count.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { captchaOfUrl, captchaStopSummary } from "./captcha";

describe("captchaOfUrl", () => {
  it("checkboxes and puzzles are told apart, invisible ones don't count", () => {
    const cases: Array<[string, ReturnType<typeof captchaOfUrl>]> = [
      [
        "https://www.google.com/recaptcha/api2/anchor?ar=1&k=x&size=normal",
        { kind: "recaptcha", blocking: false },
      ],
      [
        "https://www.recaptcha.net/recaptcha/enterprise/anchor?k=x&size=compact",
        { kind: "recaptcha", blocking: false },
      ],
      [
        "https://www.google.com/recaptcha/api2/bframe?hl=tr&k=x",
        { kind: "recaptcha", blocking: true },
      ],
      ["https://www.google.com/recaptcha/api2/anchor?k=x&size=invisible", null],
      [
        "https://newassets.hcaptcha.com/captcha/v1/abc/static/hcaptcha.html#frame=checkbox&id=1",
        { kind: "hcaptcha", blocking: false },
      ],
      [
        "https://newassets.hcaptcha.com/captcha/v1/abc/static/hcaptcha.html#frame=challenge&id=1",
        { kind: "hcaptcha", blocking: true },
      ],
      [
        "https://newassets.hcaptcha.com/captcha/v1/abc/static/hcaptcha.html#frame=checkbox-invisible",
        null,
      ],
      [
        "https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/if/ov2/av0/rcv0/0/x",
        { kind: "turnstile", blocking: false },
      ],
      ["https://js.stripe.com/v3/elements-inner-card.html", null],
      ["https://shop.example/recaptcha-settings", null],
      ["", null],
    ];
    for (const [url, expected] of cases) assert.deepEqual(captchaOfUrl(url), expected, url);
  });
});

describe("captchaStopSummary", () => {
  it("only the stop reason without problems, the problems first if there are any", () => {
    assert.match(
      captchaStopSummary("recaptcha", "/login"),
      /^The test stopped at a CAPTCHA \(reCAPTCHA\) on \/login\..*not a bug.*provider's test keys\.$/,
    );
    const withProblems = captchaStopSummary("cloudflare", "/", ['Expected "Total 10"']);
    assert.match(
      withProblems,
      /^Problems found: Expected "Total 10"\. The test stopped at a CAPTCHA/,
    );
  });
});
