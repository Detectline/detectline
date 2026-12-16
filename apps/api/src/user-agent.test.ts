import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { deviceLabel, parseUserAgent } from "@detectline/shared";

describe("deviceLabel", () => {
  it("common browsers and systems", () => {
    const cases: [string, string][] = [
      [
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36 Edg/130.0",
        "Edge on Windows",
      ],
      [
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36",
        "Chrome on macOS",
      ],
      [
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
        "Safari on iOS",
      ],
      [
        "Mozilla/5.0 (X11; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0",
        "Firefox on Linux",
      ],
      [
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/159.0 Safari/537.36",
        "Chrome on Linux",
      ],
      ["curl/8.5.0", "Unknown device"],
    ];
    for (const [ua, label] of cases) assert.equal(deviceLabel(ua), label);
    assert.equal(deviceLabel(null), "Unknown device");
  });

  it("whether it's a phone", () => {
    assert.equal(
      parseUserAgent(
        "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/130.0 Mobile Safari/537.36",
      ).mobile,
      true,
    );
    assert.equal(parseUserAgent("Mozilla/5.0 (Windows NT 10.0) Chrome/130.0").mobile, false);
  });
});
