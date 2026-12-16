/**
 * Authenticator app codes: if the test account has a `totpSecret`, the worker generates the code itself
 * on the two-step verification screen (RFC 6238 TOTP, node:crypto) and types it.
 *
 * - Only for the account whose password the agent typed with fill_credential, on the preview's own
 *   address (canUseAccountOn) and on a page where an SMS / 2FA wall (sms-wall.ts) was seen. Codes sent by
 *   SMS aren't solved with this.
 * - The secret key and the generated code are never written to the model, the report or the trace: both
 *   are added to the values to mask (loop and observation.ts). Only a "code entered / couldn't enter"
 *   note goes to the model; the event is written to the training trace as `totp`.
 * - The key may be plain base32 or an `otpauth://totp/...` URL (algorithm, digits and period come from it).
 */
import { createHmac } from "node:crypto";
import type { Page } from "playwright";
import type { TotpEntry } from "@detectline/shared";
import { canUseAccountOn, type TestAccount } from "../access";
import { findSmsWall } from "./sms-wall";

export interface TotpParams {
  key: Buffer;
  digits: number;
  period: number;
  algorithm: "sha1" | "sha256" | "sha512";
}

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function base32Decode(input: string): Buffer | null {
  const clean = input.replace(/[\s-]/g, "").replace(/=+$/, "").toUpperCase();
  if (!clean || /[^A-Z2-7]/.test(clean)) return null;
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    value = (value << 5) | BASE32.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return out.length ? Buffer.from(out) : null;
}

/** A plain base32 key or an otpauth:// URL; null if invalid. */
export function parseTotpSecret(raw: string): TotpParams | null {
  const text = raw.trim();
  let secret = text;
  let digits = 6;
  let period = 30;
  let algorithm: TotpParams["algorithm"] = "sha1";
  if (/^otpauth:\/\//i.test(text)) {
    let url: URL;
    try {
      url = new URL(text);
    } catch {
      return null;
    }
    if (url.host.toLowerCase() !== "totp") return null;
    secret = url.searchParams.get("secret") ?? "";
    digits = Number(url.searchParams.get("digits") ?? 6);
    period = Number(url.searchParams.get("period") ?? 30);
    const alg = (url.searchParams.get("algorithm") ?? "SHA1").toLowerCase();
    if (alg !== "sha1" && alg !== "sha256" && alg !== "sha512") return null;
    algorithm = alg;
  }
  const key = base32Decode(secret);
  if (!key || !Number.isInteger(digits) || digits < 6 || digits > 8) return null;
  if (!Number.isInteger(period) || period < 10 || period > 120) return null;
  return { key, digits, period, algorithm };
}

/** Values to mask: the raw value and the key in the otpauth URL. */
export function totpSecretValues(raw: string): string[] {
  const out = [raw.trim()];
  try {
    const secret = new URL(raw.trim()).searchParams.get("secret");
    if (secret) out.push(secret);
  } catch {
    // plain base32
  }
  return out;
}

/** The RFC 6238 code (`now`: epoch ms). */
export function totpCode(p: TotpParams, now = Date.now()): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(now / 1000 / p.period)));
  const mac = createHmac(p.algorithm, p.key).update(counter).digest();
  const offset = mac[mac.length - 1]! & 0x0f;
  const bin = (mac.readUInt32BE(offset) & 0x7fffffff) % 10 ** p.digits;
  return String(bin).padStart(p.digits, "0");
}

/** Time left until the code expires (ms). */
export function totpRemainingMs(p: TotpParams, now = Date.now()): number {
  const ms = p.period * 1000;
  return ms - (now % ms);
}

// A code with this little time left isn't typed: the next code is awaited (so it doesn't expire mid-submit)
const MIN_REMAINING_MS = 4_000;

const CODE_FIELD = [
  'input[autocomplete="one-time-code"]:visible',
  'input[name*="otp" i]:visible',
  'input[id*="otp" i]:visible',
  'input[name*="totp" i]:visible',
  'input[name*="code" i]:visible',
  'input[id*="code" i]:visible',
  'input[name*="token" i]:visible',
  'input[name*="mfa" i]:visible',
  'input[name*="2fa" i]:visible',
  'input[inputmode="numeric"]:visible',
].join(", ");
const TEXT_FIELD =
  'input:not([type]):visible, input[type="text"]:visible, input[type="tel"]:visible, input[type="number"]:visible';

/**
 * Types the code into the code field on the page and submits it. It may be a single field or one box per
 * digit (maxlength=1). Success: no SMS / 2FA wall left after submitting. Never throws.
 */
export async function enterTotpCode(
  page: Page,
  params: TotpParams,
  baseUrl: string,
  onCode: (code: string) => void,
): Promise<boolean> {
  try {
    if (totpRemainingMs(params) < MIN_REMAINING_MS) {
      await new Promise((r) => setTimeout(r, totpRemainingMs(params) + 200));
    }
    const code = totpCode(params);
    onCode(code);
    const boxes = page.locator('input[maxlength="1"]:visible');
    const boxCount = await boxes.count();
    let last;
    if (boxCount >= params.digits) {
      for (let i = 0; i < params.digits; i++) {
        await boxes.nth(i).fill(code[i]!, { timeout: 5_000 });
      }
      last = boxes.nth(params.digits - 1);
    } else {
      let field = page.locator(CODE_FIELD).first();
      if ((await field.count()) === 0) {
        const texts = page.locator(TEXT_FIELD);
        if ((await texts.count()) !== 1) return false;
        field = texts.first();
      }
      await field.fill(code, { timeout: 5_000 });
      last = field;
    }
    // Some forms submit themselves when the last digit is typed; Enter is harmless then
    await last.press("Enter", { timeout: 5_000 }).catch(() => {});
    await page.waitForLoadState("load", { timeout: 10_000 }).catch(() => {});
    await page.waitForTimeout(300);
    return !(await findSmsWall(page, baseUrl));
  } catch {
    return false;
  }
}

const label = (account: TestAccount) =>
  account.label
    .replace(/["\s]+/g, " ")
    .trim()
    .slice(0, 40);

/** The note sent to the model (English; the worker's own text). */
export function totpNote(entry: TotpEntry): string {
  const start = `Detectline note: this page asked for the code from an authenticator app (${entry.path}).`;
  if (entry.result === "succeeded") {
    return (
      `${start} Detectline generated the one-time code for "${entry.account}" from the test account's authenticator secret and submitted it; the page moved on. ` +
      "Continue with the flow."
    );
  }
  return (
    `${start} Detectline generated the one-time code for "${entry.account}" and submitted it, but the page still asks for a code. ` +
    "The secret may be wrong or the site may want a code sent by SMS instead; don't report this screen as a bug in the application."
  );
}

/** The parameters if the account's key is valid; null otherwise. */
export function accountTotp(account: TestAccount | null | undefined): TotpParams | null {
  return account?.totpSecret ? parseTotpSecret(account.totpSecret) : null;
}

/**
 * The run's TOTP attempts: once per page path, at most three per run. The observation (observation.ts)
 * calls it before taking the page view.
 */
export class TotpEntrant {
  readonly entries: TotpEntry[] = [];
  private readonly tried = new Set<string>();

  constructor(private readonly baseUrl: string) {}

  async check(
    page: Page,
    account: TestAccount | null,
    step: number,
    onCode: (code: string) => void,
  ): Promise<{ entry: TotpEntry; note: string } | null> {
    const params = accountTotp(account);
    if (!params || !account || page.isClosed() || this.entries.length >= 3) return null;
    let path = "/";
    try {
      path = new URL(page.url()).pathname;
    } catch {
      // couldn't read the address
    }
    if (this.tried.has(path)) return null;
    if (!canUseAccountOn(page.url(), this.baseUrl, account)) return null;
    if (!(await findSmsWall(page, this.baseUrl))) return null;
    this.tried.add(path);
    const ok = await enterTotpCode(page, params, this.baseUrl, onCode);
    const entry: TotpEntry = {
      step,
      path: path.slice(0, 300),
      account: label(account),
      result: ok ? "succeeded" : "failed",
    };
    this.entries.push(entry);
    return { entry, note: totpNote(entry) };
  }
}
