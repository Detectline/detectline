/**
 * Encryption of stored secret values (AES-256-GCM).
 *
 * Keys:
 *   SECRETS_KEY            new values are encrypted with this
 *   SECRETS_KEY_PREVIOUS   old keys (comma-separated); only for decrypting
 *
 * Format: "v2.<key id>.<iv>.<tag>.<ciphertext>" (base64url). The key id is the first 8 hex digits
 * of the key's SHA-256: the value says which key encrypted it. Old "v1.<iv>.<tag>.<ciphertext>"
 * values (without an id) are tried with every key in turn.
 *
 * Each value is encrypted with its own context (e.g. "test_account:<repoId>:<id>"), verified as AAD,
 * so an encrypted value copied to another row doesn't decrypt.
 *
 * Rotating the key: put the new key in SECRETS_KEY and the old one in SECRETS_KEY_PREVIOUS, restart
 * the api, then re-encrypt stored values with the new key using scripts/rotate-secrets.ts
 * (secrets-rotation.ts). SECRETS_KEY_PREVIOUS can be removed afterwards.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { env } from "./env";

interface Key {
  id: string;
  buf: Buffer;
}

let cached: { current: Key | null; previous: Key[] } | undefined;

function parseKey(raw: string, name: string): Key {
  const buf = Buffer.from(raw.trim(), "base64");
  if (buf.length !== 32) {
    throw new Error(`${name} must be base64 of 32 bytes (openssl rand -base64 32)`);
  }
  return { id: keyId(buf), buf };
}

/** The key's short id (first 8 hex digits of its SHA-256): doesn't reveal the key. */
export const keyId = (buf: Buffer) => createHash("sha256").update(buf).digest("hex").slice(0, 8);

function keys() {
  if (cached) return cached;
  const current = env.secretsKey.trim() ? parseKey(env.secretsKey, "SECRETS_KEY") : null;
  const previous = env.secretsKeyPrevious
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => parseKey(s, "SECRETS_KEY_PREVIOUS"))
    .filter((k) => k.id !== current?.id);
  return (cached = { current, previous });
}

/** Is SECRETS_KEY set? Without it test accounts and the Vercel secret can't be saved. */
export function secretsEnabled(): boolean {
  return keys().current !== null;
}

/** The current key's id (null if none). */
export function currentKeyId(): string | null {
  return keys().current?.id ?? null;
}

export class SecretsDisabled extends Error {
  constructor() {
    super("SECRETS_KEY isn't set");
  }
}

const b64 = (x: Buffer) => x.toString("base64url");

export function encryptSecret(plain: string, context: string): string {
  const k = keys().current;
  if (!k) throw new SecretsDisabled();
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", k.buf, iv);
  c.setAAD(Buffer.from(context));
  const enc = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return `v2.${k.id}.${b64(iv)}.${b64(c.getAuthTag())}.${b64(enc)}`;
}

function open(k: Buffer, iv: string, tag: string, enc: string, context: string): string {
  // The tag must be exactly 16 bytes, so forged values can't be tried with a truncated tag
  const d = createDecipheriv("aes-256-gcm", k, Buffer.from(iv, "base64url"), {
    authTagLength: 16,
  });
  d.setAAD(Buffer.from(context));
  d.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([d.update(Buffer.from(enc, "base64url")), d.final()]).toString("utf8");
}

export function decryptSecret(stored: string, context: string): string {
  const { current, previous } = keys();
  if (!current && !previous.length) throw new SecretsDisabled();
  const all = [...(current ? [current] : []), ...previous];
  const parts = stored.split(".");
  if (parts[0] === "v2" && parts.length === 5) {
    const [, id, iv, tag, enc] = parts as [string, string, string, string, string];
    const k = all.find((x) => x.id === id);
    if (!k) throw new Error(`The key (${id}) for this encrypted value isn't configured`);
    return open(k.buf, iv, tag, enc, context);
  }
  if (parts[0] === "v1" && parts.length === 4) {
    const [, iv, tag, enc] = parts as [string, string, string, string];
    let last: unknown;
    for (const k of all) {
      try {
        return open(k.buf, iv, tag, enc, context);
      } catch (err) {
        last = err;
      }
    }
    throw last instanceof Error ? last : new Error("Couldn't decrypt the value");
  }
  throw new Error("Unknown encrypted value format");
}

/** Is the value encrypted with the current key? If not, it should be re-encrypted. */
export function needsRotation(stored: string): boolean {
  const id = currentKeyId();
  const parts = stored.split(".");
  return !(parts[0] === "v2" && parts[1] === id);
}

/** For changing the key in tests. */
export function resetSecretsKeyCache() {
  cached = undefined;
}
