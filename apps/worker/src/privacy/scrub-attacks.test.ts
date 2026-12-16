/** Masking: service keys, encoded forms of secrets and patterns that hang. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PersonalDataScrubber } from "./personal";
import { scrubSensitiveText, SecretScrubber } from "./scrub";

// Written in pieces so repository scanners don't take them for real keys
const KEYS = [
  ["AKIA", "IOSFODNN7EXAMPLE"],
  ["AIza", `Sy${"a1".repeat(16)}b`],
  ["xox", "b-123456789012-abcdefABCDEF1234"],
  ["glpat", "-abcdefghij1234567890"],
  ["npm", `_${"a1".repeat(18)}`],
  ["SG", `.${"a".repeat(22)}.${"b".repeat(43)}`],
  ["whsec", `_${"a".repeat(32)}`],
  ["GOCSPX", `-${"a".repeat(28)}`],
  ["hf", `_${"a".repeat(34)}`],
  ["re", `_A1b2C3d4_${"a".repeat(20)}`],
  ["-----BEGIN PRIVATE ", "KEY-----\nMIIabc\n-----END PRIVATE KEY-----"],
  ["-----BEGIN RSA PRIVATE ", "KEY-----\nMIIabc"],
].map((p) => p.join(""));

describe("service keys", () => {
  for (const k of KEYS) {
    it(k.slice(0, 24), () => {
      const out = scrubSensitiveText(`key is ${k}`);
      assert.equal(out, "key is [REDACTED_KEY]");
    });
  }

  it("a password in a connection URL", () => {
    for (const u of [
      "postgres://u:s3cret-pw@db/x",
      "redis://:s3cret-pw@h",
      "wss://a:s3cret-pw@h",
    ]) {
      assert.ok(!scrubSensitiveText(u).includes("s3cret-pw"), u);
    }
  });

  it("ordinary text doesn't change", () => {
    const t =
      "Order AKIA-12, size re_order_total, SG.1, npm_config, hf_model, http://localhost:3000/a@b, " +
      "12:30 - 13:45, https://shop.test/@user";
    assert.equal(scrubSensitiveText(t), t);
  });
});

describe("encoded forms of recorded secrets", () => {
  const pw = `p@ss w<o>rd"1&2'`;
  const s = new SecretScrubber();
  s.registerSecret(pw, "password");
  const url = encodeURIComponent(pw);
  const b64 = Buffer.from(pw).toString("base64");
  const forms: Record<string, string> = {
    düz: pw,
    url,
    "url küçük harf": url.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()),
    form: url.replace(/%20/g, "+"),
    base64: b64,
    "base64 dolgusuz": b64.replace(/=+$/, ""),
    json: JSON.stringify(pw).slice(1, -1),
    html: "p@ss w&lt;o&gt;rd&quot;1&amp;2&#39;",
  };
  for (const [name, form] of Object.entries(forms)) {
    it(name, () => assert.ok(!s.scrub(`x ${form} y`).includes(form.slice(0, 12))));
  }

  it("masked in the view sent to the model too", () => {
    assert.ok(!s.maskRegistered(`/login?x=${url}`).includes(url));
  });

  it("encoded forms of short secrets aren't searched for", () => {
    const short = new SecretScrubber();
    short.registerSecret("a&b", "password");
    assert.equal(short.maskRegistered("YSZi a&amp;b"), "YSZi a&amp;b");
  });
});

describe("doesn't hang on malicious long text", () => {
  const n = 60_000;
  const texts: Record<string, string> = {
    letters: "a".repeat(n),
    digits: "1".repeat(n),
    dashes: "1-".repeat(n / 2),
    dots: "a.".repeat(n / 2),
    percent: "%".repeat(n),
    email: "a@".repeat(n / 2),
    "email domain": `a@${"a.".repeat(n / 2)}`,
    aria: `- textbox "x" ${"[a] ".repeat(n / 4)}`,
    url: `https://${"a".repeat(n)}`,
    "url repeat": "https://a:".repeat(n / 10),
    key: "-----BEGIN PRIVATE KEY-----".repeat(n / 27),
    "SG.": `SG.${"a".repeat(n)}`,
  };
  for (const [name, text] of Object.entries(texts)) {
    it(name, () => {
      const started = Date.now();
      scrubSensitiveText(text);
      new PersonalDataScrubber().scrub(text);
      assert.ok(Date.now() - started < 1_000, `${Date.now() - started} ms`);
    });
  }

  it("email masking is preserved", () => {
    const out = new PersonalDataScrubber().scrub("Contact ali.veli+x@mail.shop.com.tr now");
    assert.ok(!out.includes("ali.veli"), out);
  });
});
