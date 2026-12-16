/**
 * The browser's language and time zone: without them in the job, the default behavior (the worker default
 * locale, no note in the prompt); valid values become canonical, invalid ones are ignored (the job doesn't drop).
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { RunJob } from "@detectline/shared";
import { browserLocale, localeContextBlock, siteLanguageOf } from "./locale";

describe("browserLocale", () => {
  it("without them, the default locale, no time zone, no note in the prompt", () => {
    const l = browserLocale({});
    assert.deepEqual(l, { locale: "en-US", custom: false });
    assert.equal(localeContextBlock(l), "");
  });

  it("valid language and time zone in canonical form; a note in the prompt", () => {
    const l = browserLocale({ locale: "en-us", timezoneId: "America/New_York" });
    assert.deepEqual(l, { locale: "en-US", timezoneId: "America/New_York", custom: true });
    assert.equal(
      localeContextBlock(l),
      "Browser: language en-US, time zone America/New_York. Dates, amounts and texts appear as users with these settings see them.\n",
    );
  });

  it("invalid values are ignored", () => {
    assert.deepEqual(browserLocale({ locale: "xx-INVALID-zzzzzzzzzz", timezoneId: "Mars/Base" }), {
      locale: "en-US",
      custom: false,
    });
  });

  it("RunJob: a malformed language or time zone doesn't drop the job", () => {
    const job = RunJob.parse({
      runId: "00000000-0000-4000-8000-000000000001",
      baseUrl: "https://shop.test",
      flow: { name: "cart", instructions: "Check the cart." },
      locale: "en US; drop table",
      timezoneId: "../../etc",
    });
    assert.equal(job.locale, undefined);
    assert.equal(job.timezoneId, undefined);
  });
});

describe("siteLanguageOf", () => {
  it("canonicalizes the <html lang> value, drops invalid ones", () => {
    assert.equal(siteLanguageOf("en"), "en");
    assert.equal(siteLanguageOf("en_us"), "en-US");
    assert.equal(siteLanguageOf(" de-de "), "de-DE");
    assert.equal(siteLanguageOf(""), undefined);
    assert.equal(siteLanguageOf(null), undefined);
    assert.equal(siteLanguageOf("{{lang}}"), undefined);
  });
});
