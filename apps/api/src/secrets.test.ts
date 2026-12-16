import assert from "node:assert/strict";
import { createCipheriv, randomBytes } from "node:crypto";
import { describe, it } from "node:test";

for (const [k, v] of Object.entries({
  DATABASE_URL: "postgres://localhost:5432/unused",
  REDIS_URL: "redis://localhost:6379",
  INTERNAL_API_TOKEN: "test",
  BETTER_AUTH_SECRET: "x".repeat(32),
}))
  process.env[k] ??= v;
const { env } = await import("./env");
const s = await import("./secrets");

const A = randomBytes(32).toString("base64");
const B = randomBytes(32).toString("base64");
function use(current: string, previous = "") {
  env.secretsKey = current;
  env.secretsKeyPrevious = previous;
  s.resetSecretsKeyCache();
}

/** Encrypts in the old format (v1, no key id). */
function v1(plain: string, context: string, key: string) {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", Buffer.from(key, "base64"), iv);
  c.setAAD(Buffer.from(context));
  const enc = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  const b = (x: Buffer) => x.toString("base64url");
  return `v1.${b(iv)}.${b(c.getAuthTag())}.${b(enc)}`;
}

describe("secret values", () => {
  it("a new value is written with the key id and decrypts with the same context", () => {
    use(A);
    const id = s.currentKeyId()!;
    assert.match(id, /^[0-9a-f]{8}$/);
    const enc = s.encryptSecret("hunter2", "test_account:1:x");
    assert.ok(enc.startsWith(`v2.${id}.`));
    assert.equal(s.decryptSecret(enc, "test_account:1:x"), "hunter2");
    assert.throws(() => s.decryptSecret(enc, "test_account:2:x"), "can't be copied to another row");
    assert.equal(s.needsRotation(enc), false);
  });

  it("after a key change old values are read with SECRETS_KEY_PREVIOUS and should be re-encrypted", () => {
    use(A);
    const old = s.encryptSecret("token", "slack_webhook:5");
    const legacy = v1("pw", "basic_auth:5", A);
    use(B, A);
    assert.equal(s.decryptSecret(old, "slack_webhook:5"), "token");
    assert.equal(s.decryptSecret(legacy, "basic_auth:5"), "pw");
    assert.equal(s.needsRotation(old), true);
    assert.equal(s.needsRotation(legacy), true);
    const fresh = s.encryptSecret("token", "slack_webhook:5");
    assert.equal(s.needsRotation(fresh), false);
    // If the old key is removed the old value can't be decrypted, and the error names the key
    use(B);
    assert.throws(
      () => s.decryptSecret(old, "slack_webhook:5"),
      /key \([0-9a-f]{8}\) for this encrypted value isn't configured/,
    );
    assert.throws(() => s.decryptSecret(legacy, "basic_auth:5"));
  });

  it("format and key errors", () => {
    use(A);
    assert.throws(() => s.decryptSecret("v3.x.y", "c"), /Unknown/);
    use("");
    assert.equal(s.secretsEnabled(), false);
    assert.throws(() => s.encryptSecret("x", "c"), s.SecretsDisabled);
    env.secretsKey = "short";
    s.resetSecretsKeyCache();
    assert.throws(() => s.secretsEnabled(), /32 bytes/);
    use(A);
  });
});
