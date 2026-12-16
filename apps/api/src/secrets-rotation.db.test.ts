/**
 * Key rotation (secrets-rotation.ts), with a real Postgres: every column encrypted with the old key
 * is re-encrypted with the new one, a second run does nothing, undecryptable values are reported.
 * Also checks that every encrypted column in the schema is on the list.
 */
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import pg from "pg";

const TEST_DB =
  process.env.TEST_DATABASE_URL ??
  "postgres://detectline:detectline@localhost:5432/detectline_test";

async function schemaReady(): Promise<boolean> {
  const client = new pg.Client({ connectionString: TEST_DB, connectionTimeoutMillis: 1500 });
  try {
    await client.connect();
    const r = await client.query(
      "select 1 from information_schema.columns where table_name = 'repo_settings' and column_name = 'jira_token_enc'",
    );
    return r.rowCount === 1;
  } catch {
    return false;
  } finally {
    await client.end().catch(() => {});
  }
}
const ready = await schemaReady();

const A = randomBytes(32).toString("base64");
const B = randomBytes(32).toString("base64");
Object.assign(process.env, {
  DATABASE_URL: TEST_DB,
  REDIS_URL: process.env.REDIS_URL ?? "redis://localhost:6379",
  INTERNAL_API_TOKEN: "test",
  BETTER_AUTH_SECRET: "t".repeat(40),
  SECRETS_KEY: A,
  SECRETS_KEY_PREVIOUS: "",
});

describe("key rotation", { skip: !ready && "TEST_DATABASE_URL not ready" }, () => {
  let db: typeof import("./db/client").db;
  let schema: typeof import("./db/schema");
  let s: typeof import("./secrets");
  let rot: typeof import("./secrets-rotation");
  let eq: typeof import("drizzle-orm").eq;
  const repoId = 9_100_000 + Math.floor(Math.random() * 99_999);
  const accountId = randomUUID();

  before(async () => {
    ({ db } = await import("./db/client"));
    schema = await import("./db/schema");
    s = await import("./secrets");
    rot = await import("./secrets-rotation");
    ({ eq } = await import("drizzle-orm"));
    // Other tests mark teams as having a key with a placeholder that isn't a real ciphertext
    await db.update(schema.teams).set({ anthropicKeyEnc: null });
  });

  after(async () => {
    await db?.delete(schema.testAccounts).where(eq(schema.testAccounts.repoId, repoId));
    await db?.delete(schema.repoSettings).where(eq(schema.repoSettings.repoId, repoId));
    await (db as unknown as { $client?: { end(): Promise<void> } })?.$client?.end();
  });

  it("every encrypted column in the schema is on the list", () => {
    const enc = Object.keys(schema.repoSettings).filter((k) => k.endsWith("Enc"));
    assert.deepEqual(enc.sort(), Object.keys(rot.REPO_COLUMNS).sort());
  });

  it("values encrypted with the old key are re-encrypted; running again does nothing", async () => {
    const { env } = await import("./env");
    const values: Record<string, string> = {};
    for (const [col, ctx] of Object.entries(rot.REPO_COLUMNS))
      values[col] = s.encryptSecret(`secret-${col}`, ctx(repoId));
    await db.insert(schema.repoSettings).values({ repoId, ...values });
    await db.insert(schema.testAccounts).values({
      id: accountId,
      repoId,
      label: "Buyer",
      username: "buyer@shop.test",
      passwordEnc: s.encryptSecret("pw-123", `test_account:${repoId}:${accountId}`),
    });

    // The key changed: new B, old A
    env.secretsKey = B;
    env.secretsKeyPrevious = A;
    s.resetSecretsKeyCache();
    const dry = await rot.rotateSecrets({ dryRun: true });
    assert.ok(dry.rotated >= 9);
    const [still] = await db
      .select()
      .from(schema.repoSettings)
      .where(eq(schema.repoSettings.repoId, repoId));
    assert.equal(still!.slackWebhookEnc, values.slackWebhookEnc, "a dry run writes nothing");

    const first = await rot.rotateSecrets();
    assert.equal(first.failed.length, 0, JSON.stringify(first.failed));
    assert.ok(first.rotated >= 9);
    const second = await rot.rotateSecrets();
    assert.equal(second.rotated, 0);

    // The old key is no longer needed
    env.secretsKeyPrevious = "";
    s.resetSecretsKeyCache();
    const [row] = await db
      .select()
      .from(schema.repoSettings)
      .where(eq(schema.repoSettings.repoId, repoId));
    for (const [col, ctx] of Object.entries(rot.REPO_COLUMNS)) {
      const v = (row as unknown as Record<string, string>)[col]!;
      assert.ok(v.startsWith(`v2.${s.currentKeyId()}.`), col);
      assert.equal(s.decryptSecret(v, ctx(repoId)), `secret-${col}`);
    }
    const [acc] = await db
      .select()
      .from(schema.testAccounts)
      .where(eq(schema.testAccounts.id, accountId));
    assert.equal(
      s.decryptSecret(acc!.passwordEnc, `test_account:${repoId}:${accountId}`),
      "pw-123",
    );
  });

  it("a value no key can decrypt is reported and left alone", async () => {
    const C = randomBytes(32).toString("base64");
    const { env } = await import("./env");
    env.secretsKey = C;
    s.resetSecretsKeyCache();
    const orphan = s.encryptSecret("lost", `slack_webhook:${repoId}`);
    await db
      .update(schema.repoSettings)
      .set({ slackWebhookEnc: orphan })
      .where(eq(schema.repoSettings.repoId, repoId));
    env.secretsKey = B;
    s.resetSecretsKeyCache();
    const r = await rot.rotateSecrets();
    assert.equal(r.failed.length, 1);
    assert.match(r.failed[0]!.where, /slackWebhookEnc/);
    const [row] = await db
      .select()
      .from(schema.repoSettings)
      .where(eq(schema.repoSettings.repoId, repoId));
    assert.equal(row!.slackWebhookEnc, orphan);
  });
});
