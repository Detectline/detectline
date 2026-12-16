/** TOTP (RFC 6238, SHA-1, 6 digits, 30 s): pure functions, no database. */
import { createHmac, timingSafeEqual } from "node:crypto";

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export function base32Decode(s: string): Buffer {
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of s.replace(/=+$/, "").toUpperCase()) {
    const i = BASE32.indexOf(ch);
    if (i < 0) continue;
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function hotp(key: Buffer, counter: number): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = createHmac("sha1", key).update(msg).digest();
  const o = h[h.length - 1]! & 15;
  const n = (((h[o]! & 127) << 24) | (h[o + 1]! << 16) | (h[o + 2]! << 8) | h[o + 3]!) % 1_000_000;
  return n.toString().padStart(6, "0");
}

/** The current 6-digit code (for tests). */
export const totpCode = (key: Buffer, now = Date.now()) => hotp(key, Math.floor(now / 30_000));

/** Whether a 6-digit TOTP code is valid for this key (previous, current, next 30 s). */
export function verifyTotp(key: Buffer, code: string, now = Date.now()): boolean {
  if (!/^\d{6}$/.test(code)) return false;
  const counter = Math.floor(now / 30_000);
  let ok = false;
  for (let i = -1; i <= 1; i++) {
    ok = timingSafeEqual(Buffer.from(hotp(key, counter + i)), Buffer.from(code)) || ok;
  }
  return ok;
}
