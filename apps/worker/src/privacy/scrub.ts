/**
 * The PII and secret scrubbing layer.
 *
 * Makes sure passwords, payment card numbers, CVCs, OTPs, session tokens, JWTs, API keys and sensitive
 * URL parameters are scrubbed not only from `StepResult.input` but also from `StepResult.detail`, page
 * ARIA snapshots, the run summary, discovered project context and the fine-tuning training trace.
 */
import type { StepResult } from "@detectline/shared";

export interface FillMaskHint {
  type?: string;
  autocomplete?: string;
}

export type SecretTag = "card" | "cvc" | "otp" | "password" | "token" | "secret";

export const EXCLUDED_FIELD_RE =
  /discount|promo|indirim|kupon|coupon|posta kodu|postal code|zip code/i;
// The cardholder's name isn't sensitive; showing it in reports makes the step understandable
export const CARD_HOLDER_RE =
  /holder|name on card|cardholder|kart sahibi|kart üzerindeki (?:isim|ad)|kart uzerindeki (?:isim|ad)/i;
export const NON_SECRET_CC_TOKENS = new Set([
  "cc-name",
  "cc-given-name",
  "cc-family-name",
  "cc-additional-name",
]);
/** Words in a field name that count as sensitive (also used by the image mask: browser/field-mask.ts). */
export const SENSITIVE_FIELD_WORDS = [
  "card",
  "kart",
  "cvc",
  "cvv",
  "password",
  "şifre",
  "sifre",
  "parola",
  "\\bpin\\b",
  "güvenlik",
  "guvenlik",
  "secret",
  "gizli",
  "otp",
  "code",
  "kod",
];
const SENSITIVE_FIELD_RE = new RegExp(SENSITIVE_FIELD_WORDS.join("|"), "i");
const CARD_FIELD_RE = /card|kart/i;
const NON_CARD_NUMBER_RE =
  /cvc|cvv|password|şifre|sifre|parola|\bpin\b|güvenlik|guvenlik|secret|gizli|otp|code|kod/i;

// Identity/session fields additionally protected in ARIA snapshot lines and JSON fields
const ARIA_EXTRA_SENSITIVE_RE =
  /tc\s*kimlik|tckn|kimlik\s*no|national\s*id|\bssn\b|vergi\s*no|iban|session|cookie|bearer|jwt|token|api[-_\s]*key|son\s*kullanma|expiry|expiration/i;

const ALREADY_MASKED_RE = /^\*{4}\d{0,4}$|^\[REDACTED(?:_[A-Z0-9_]+(?::\*{4}\d{0,4})?)?\]$/;

function normalizeFieldText(fieldName: string): string {
  return `${fieldName.toLowerCase()} ${fieldName.toLocaleLowerCase("tr-TR")}`;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Decides whether a `fill` target holds sensitive data, from both DOM attributes
 * (`type="password"`, `autocomplete="one-time-code"`, `autocomplete="cc-*"`) and the field label.
 */
export function isSensitiveField(fieldName: string, domHint?: FillMaskHint): boolean {
  const inputType = domHint?.type?.trim().toLowerCase() ?? "";
  const acTokens = (domHint?.autocomplete ?? "").trim().toLowerCase().split(/\s+/).filter(Boolean);

  if (inputType === "password" || acTokens.includes("one-time-code")) {
    return true;
  }
  if (acTokens.some((token) => token.startsWith("cc-") && !NON_SECRET_CC_TOKENS.has(token))) {
    return true;
  }

  const normalized = normalizeFieldText(fieldName);
  if (EXCLUDED_FIELD_RE.test(normalized)) return false;
  if (CARD_HOLDER_RE.test(normalized)) return false;
  return SENSITIVE_FIELD_RE.test(normalized);
}

/** Decides whether an `ARIA` snapshot control label (textbox, spinbutton etc.) is hidden. */
export function isSensitiveAriaLabel(fieldName: string): boolean {
  if (isSensitiveField(fieldName)) return true;
  const normalized = normalizeFieldText(fieldName);
  if (EXCLUDED_FIELD_RE.test(normalized)) return false;
  if (CARD_HOLDER_RE.test(normalized)) return false;
  return ARIA_EXTRA_SENSITIVE_RE.test(normalized);
}

/** Safely masks a sensitive field value like a card number, CVC, password or OTP. */
export function maskSensitiveValue(
  fieldName: string,
  value: string,
  domHint?: FillMaskHint,
): string {
  if (!isSensitiveField(fieldName, domHint)) return value;

  const digits = value.replace(/\D/g, "");
  const acTokens = (domHint?.autocomplete ?? "").trim().toLowerCase().split(/\s+/).filter(Boolean);
  const ccToken = acTokens.find((token) => token.startsWith("cc-"));
  if (ccToken) {
    return ccToken === "cc-number" && digits.length > 12 ? `****${digits.slice(-4)}` : "****";
  }

  const normalized = normalizeFieldText(fieldName);
  const isCardNumberField = CARD_FIELD_RE.test(normalized) && !NON_CARD_NUMBER_RE.test(normalized);
  if (isCardNumberField && digits.length > 12) {
    return `****${digits.slice(-4)}`;
  }

  return "****";
}

function maskAriaControlValue(fieldName: string, rawValue: string): string {
  const digits = rawValue.replace(/\D/g, "");
  const normalized = normalizeFieldText(fieldName);
  const isCardNumberField = CARD_FIELD_RE.test(normalized) && !NON_CARD_NUMBER_RE.test(normalized);
  if (isCardNumberField && digits.length > 12) {
    return `****${digits.slice(-4)}`;
  }
  return "****";
}

/** Masks the sensitive value in a `fill` argument before `StepResult.input` and the trace are saved. */
export function sanitizeToolInput(
  toolName: string,
  input: Record<string, unknown>,
  domHint?: FillMaskHint,
): Record<string, unknown> {
  if (toolName === "fill" && input.name != null && input.value != null) {
    return {
      ...input,
      value: maskSensitiveValue(String(input.name), String(input.value), domHint),
    };
  }
  return input;
}

/** Derives the secret category from the field name and DOM hint. */
export function inferSecretTag(fieldName: string, domHint?: FillMaskHint): SecretTag {
  const inputType = domHint?.type?.trim().toLowerCase() ?? "";
  const ac = (domHint?.autocomplete ?? "").trim().toLowerCase();
  const normalized = normalizeFieldText(fieldName);

  if (inputType === "password" || /password|şifre|sifre|parola/.test(normalized)) {
    return "password";
  }
  if (ac.includes("one-time-code") || /\botp\b|doğrulama kodu|dogrulama kodu/.test(normalized)) {
    return "otp";
  }
  if (ac.includes("cc-csc") || /cvc|cvv|güvenlik|guvenlik|\bpin\b/.test(normalized)) {
    return "cvc";
  }
  if (
    ac.includes("cc-number") ||
    (CARD_FIELD_RE.test(normalized) && !NON_CARD_NUMBER_RE.test(normalized))
  ) {
    return "card";
  }
  if (/token|jwt|bearer|session|cookie|api[-_\s]*key/.test(normalized)) {
    return "token";
  }
  return "secret";
}

/** Validates likely real/test payment card numbers with the Luhn mod-10 algorithm. */
export function isValidLuhn(digits: string): boolean {
  if (!/^\d{13,19}$/.test(digits)) return false;
  let sum = 0;
  let doubleNext = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (doubleNext) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    doubleNext = !doubleNext;
  }
  return sum % 10 === 0;
}

function placeholderForTag(tag: SecretTag, value?: string): string {
  switch (tag) {
    case "card": {
      const digits = (value ?? "").replace(/\D/g, "");
      return digits.length >= 4 ? `****${digits.slice(-4)}` : "[REDACTED_CARD]";
    }
    case "cvc":
      return "[REDACTED_CVC]";
    case "otp":
      return "[REDACTED_OTP]";
    case "token":
      return "[REDACTED_TOKEN]";
    default:
      return "[REDACTED_SECRET]";
  }
}

const BEARER_RE = /\b(Bearer)\s+[A-Za-z0-9\-._~+/]{8,}=*\b/gi;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const KNOWN_KEY_RE =
  /\b(?:sk-ant-[A-Za-z0-9_-]{10,}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{10,}|sk-[A-Za-z0-9_-]{20,}|(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g;
// Cloud and service keys: AWS, Google, Slack, GitLab, npm, SendGrid, webhook signatures,
// Google OAuth, Hugging Face, Resend
const SERVICE_KEY_RE =
  /\b(?:(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[A-Za-z0-9_-]{35}|xox[abeoprs]-[A-Za-z0-9-]{10,200}|glpat-[A-Za-z0-9_-]{20,100}|npm_[A-Za-z0-9]{36}|SG\.[A-Za-z0-9_-]{16,64}\.[A-Za-z0-9_-]{16,128}|whsec_[A-Za-z0-9+/=]{16,128}|GOCSPX-[A-Za-z0-9_-]{20,64}|hf_[A-Za-z0-9]{30,64}|re_[A-Za-z0-9]{6,16}_[A-Za-z0-9]{16,40})/g;
const PRIVATE_KEY_RE =
  /-----BEGIN (?:[A-Z]{1,12} ){0,2}PRIVATE KEY-----[\s\S]{0,10000}?(?:-----END (?:[A-Z]{1,12} ){0,2}PRIVATE KEY-----|$)/g;
const URL_CREDENTIALS_RE =
  /\b((?:https?|wss?|ftp|postgres(?:ql)?|mysql|mongodb(?:\+srv)?|rediss?|amqps?):\/\/)([^:\s/@"'<>]{0,256}):([^@\s/"'<>]{1,256})@/gi;
const URL_PARAM_RE = /([?&#])([a-zA-Z0-9_.-]+)=([^&#\s"'<>]+)/g;
const ALWAYS_SECRET_PARAM_RE =
  /^(?:token|access_token|refresh_token|id_token|session|session_id|sid|jwt|secret|api_key|apikey|password|passwd|pwd|otp|cvc|cvv|signature|sig|auth_token|client_secret|bearer)$/i;
const LONG_SECRET_PARAM_RE = /^(?:code|auth|key)$/i;

const COOKIE_TOKEN_RE =
  /\b(connect\.sid|better-auth\.session_token|__Secure-better-auth\.session_token|session_?id|session_?token|auth_?token|csrf_?token|xsrf_?token|access_?token|refresh_?token)=([^;\s"'&]+)/gi;
const AUTH_HEADER_RE =
  /\b(Authorization|X-Internal-Token|X-Api-Key|Cookie|Set-Cookie)\s*:\s*(?:Bearer\s+)?([A-Za-z0-9._~+/=-]{12,}|s%3A[^;\s"']+)/gi;

const IBAN_RE = /\bTR\d{2}(?:[ \-]?\d{4}){5}[ \-]?\d{2}\b/gi;
const JSON_SECRET_FIELD_RE =
  /("(?:cardNumber|card_number|pan|cvc|cvv|securityCode|otp|pin|password|passwd|secret|token|access_token|accessToken|refresh_token|refreshToken|id_token|idToken|sessionToken|sessionId|session_id|apiKey|api_key)"\s*:\s*")([^"]*)(")/gi;

const ARIA_CONTROL_LINE_RE =
  /^([ \t]*-\s+(?:textbox|spinbutton|searchbox|combobox)\s+"([^"]+)"(?:\s+\[[^\]]+\])*:\s*)(.+)$/gm;
const POSSIBLE_PAN_RE = /(?<![\d.])(?:\d[ -]?){12,18}\d(?![\d.,])/g;

const SENSITIVE_OBJECT_KEY_RE =
  /^(?:cardNumber|card_number|pan|cvc|cvv|securityCode|otp|pin|password|passwd|secret|token|access_token|accessToken|refresh_token|refreshToken|id_token|idToken|sessionToken|sessionId|session_id|apiKey|api_key)$/i;

function applyRegex(
  input: string,
  re: RegExp,
  replacer: string | ((...args: string[]) => string),
): { text: string; count: number } {
  let count = 0;
  const text = input.replace(re, (...args) => {
    const match = args[0] as string;
    const next = typeof replacer === "function" ? replacer(...(args as string[])) : replacer;
    if (next !== match) count += 1;
    return next;
  });
  return { text, count };
}

function scrubStatelessWithCount(input: string): { text: string; count: number } {
  if (!input) return { text: input, count: 0 };

  let text = input;
  let total = 0;
  const step = (res: { text: string; count: number }) => {
    text = res.text;
    total += res.count;
  };

  step(applyRegex(text, URL_CREDENTIALS_RE, "$1[REDACTED_CREDENTIALS]@"));
  step(applyRegex(text, BEARER_RE, "$1 [REDACTED_TOKEN]"));
  step(applyRegex(text, JWT_RE, "[REDACTED_JWT]"));
  step(applyRegex(text, PRIVATE_KEY_RE, "[REDACTED_KEY]"));
  step(applyRegex(text, KNOWN_KEY_RE, "[REDACTED_KEY]"));
  step(applyRegex(text, SERVICE_KEY_RE, "[REDACTED_KEY]"));
  step(
    applyRegex(text, URL_PARAM_RE, (full, sep, key, val) => {
      if (ALREADY_MASKED_RE.test(val)) return full;
      if (ALWAYS_SECRET_PARAM_RE.test(key) || (LONG_SECRET_PARAM_RE.test(key) && val.length >= 8)) {
        return `${sep}${key}=[REDACTED_PARAM]`;
      }
      return full;
    }),
  );
  step(
    applyRegex(text, COOKIE_TOKEN_RE, (full, key, val) =>
      ALREADY_MASKED_RE.test(val) ? full : `${key}=[REDACTED_TOKEN]`,
    ),
  );
  step(
    applyRegex(text, AUTH_HEADER_RE, (full, header, val) =>
      ALREADY_MASKED_RE.test(val) ? full : `${header}: [REDACTED_TOKEN]`,
    ),
  );
  step(applyRegex(text, IBAN_RE, "[REDACTED_IBAN]"));
  step(
    applyRegex(text, JSON_SECRET_FIELD_RE, (full, prefix, val, suffix) => {
      if (!val || ALREADY_MASKED_RE.test(val)) return full;
      const lower = prefix.toLowerCase();
      if (/(?:cardnumber|card_number|pan)/.test(lower)) {
        const digits = val.replace(/\D/g, "");
        return `${prefix}${digits.length >= 4 ? `****${digits.slice(-4)}` : "[REDACTED_CARD]"}${suffix}`;
      }
      if (/cvc|cvv/.test(lower)) return `${prefix}[REDACTED_CVC]${suffix}`;
      if (/otp/.test(lower)) return `${prefix}[REDACTED_OTP]${suffix}`;
      return `${prefix}[REDACTED_SECRET]${suffix}`;
    }),
  );
  step(
    applyRegex(text, ARIA_CONTROL_LINE_RE, (full, prefix, label, rawVal) => {
      const trimmed = rawVal.trim();
      if (!trimmed || trimmed.startsWith("/")) return full;
      if (!isSensitiveAriaLabel(label)) return full;
      const quote =
        (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
        (trimmed.startsWith("'") && trimmed.endsWith("'"))
          ? trimmed[0]
          : "";
      const unquoted = quote ? trimmed.slice(1, -1) : trimmed;
      if (!unquoted || ALREADY_MASKED_RE.test(unquoted)) return full;
      const masked = maskAriaControlValue(label, unquoted);
      return `${prefix}${quote}${masked}${quote}`;
    }),
  );
  step(
    applyRegex(text, POSSIBLE_PAN_RE, (match) => {
      const digits = match.replace(/\D/g, "");
      if (digits.length < 13 || digits.length > 19) return match;
      if (!/^[2-69]/.test(digits) || !isValidLuhn(digits)) return match;
      return `****${digits.slice(-4)}`;
    }),
  );

  return { text, count: total };
}

/**
 * Scrubs session/identity/payment data from a single text with stateless rules.
 * E.g. for safe use in error summaries outside a run.
 */
export function scrubSensitiveText(text: string): string {
  return scrubStatelessWithCount(text).text;
}

/** Encoded forms of secrets shorter than this aren't searched for: they could collide with random text. */
const MIN_ENCODED_SECRET_CHARS = 8;

/** Other forms a secret can appear in: URL, base64, JSON and HTML. */
function encodedForms(secret: string): string[] {
  if (secret.length < MIN_ENCODED_SECRET_CHARS) return [];
  let url: string;
  try {
    url = encodeURIComponent(secret);
  } catch {
    url = secret; // text with unpaired surrogates can't be encoded
  }
  const base64 = Buffer.from(secret, "utf8").toString("base64");
  const json = JSON.stringify(secret).slice(1, -1);
  const html = secret.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const forms = [
    url,
    url.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()),
    url.replace(/%20/g, "+"),
    // Padding (=) may not appear
    base64.replace(/=+$/, ""),
    base64.replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_"),
    json,
    html,
    html.replace(/"/g, "&quot;").replace(/'/g, "&#39;"),
  ];
  return [...new Set(forms)].filter((f) => f !== secret);
}

interface DynamicRule {
  tag: SecretTag;
  pattern: RegExp;
  replacement: string;
}

/**
 * Collects the dynamic secret values observed during a single test run (`fill` inputs, `get_test_card`
 * and `get_otp` outputs) and scrubs them from all text/structured fields.
 */
/** Values entering the mask list: a crashed run's trace is cleaned with the same list in the main process. */
export type ScrubberEvent =
  { kind: "secret"; value: string; tag: SecretTag } | { kind: "sensitive" };

export class SecretScrubber {
  private readonly registered = new Map<string, DynamicRule>();
  private sortedRulesCache: DynamicRule[] | null = null;
  private sensitive = false;
  redactionCount = 0;

  /** `listener`: every recorded secret value and sensitive input flag is also reported to it. */
  constructor(private readonly listener?: (event: ScrubberEvent) => void) {}

  get hadSensitiveInputs(): boolean {
    return this.sensitive;
  }

  set hadSensitiveInputs(value: boolean) {
    if (value && !this.sensitive) this.listener?.({ kind: "sensitive" });
    this.sensitive = value;
  }

  /**
   * Adds a secret value used or produced during the run to the scrub list.
   * Short (3-5 digit) purely numeric CVC/PIN values don't go into global substring matching, so product
   * amounts aren't broken; they're scrubbed from ARIA control lines and JSON fields.
   */
  registerSecret(rawValue: string, tag: SecretTag = "secret"): void {
    this.listener?.({ kind: "secret", value: rawValue, tag });
    const trimmed = rawValue.trim();
    if (trimmed.length < 3 || ALREADY_MASKED_RE.test(trimmed)) return;

    if (tag === "card") {
      const digits = trimmed.replace(/\D/g, "");
      if (digits.length >= 12) {
        const key = `card:${digits}`;
        if (!this.registered.has(key)) {
          const grouped = digits.split("").map(escapeRegex).join("[\\s-]?");
          this.registered.set(key, {
            tag,
            pattern: new RegExp(`(?<![\\d.])${grouped}(?![\\d.,])`, "g"),
            replacement: placeholderForTag("card", digits),
          });
          this.sortedRulesCache = null;
        }
        return;
      }
    }

    const isPureDigits = /^\d+$/.test(trimmed);
    // 3-5 digit plain numbers (CVC: "123", a short PIN) are only scrubbed in contextual fields (ARIA
    // textbox, JSON cvc/pin field, tool_use input) to avoid clashing with amounts/product codes.
    if (tag === "cvc" || (isPureDigits && trimmed.length < 6)) {
      return;
    }

    const key = `${tag}:${trimmed}`;
    if (this.registered.has(key)) return;

    const pattern = isPureDigits
      ? new RegExp(`(?<![\\d.,])${escapeRegex(trimmed)}(?![\\d.,])`, "g")
      : new RegExp(escapeRegex(trimmed), "g");

    this.registered.set(key, {
      tag,
      pattern,
      replacement: placeholderForTag(tag, trimmed),
    });
    for (const encoded of encodedForms(trimmed)) {
      const encodedKey = `${tag}:${encoded}`;
      if (this.registered.has(encodedKey)) continue;
      this.registered.set(encodedKey, {
        tag,
        pattern: new RegExp(escapeRegex(encoded), "g"),
        replacement: placeholderForTag(tag, trimmed),
      });
    }
    this.sortedRulesCache = null;
  }

  /** Records the value and sets the flag if the `fill` call types into a sensitive field. */
  registerSensitiveFill(fieldName: string, value: string, domHint?: FillMaskHint): boolean {
    if (!isSensitiveField(fieldName, domHint)) return false;
    this.hadSensitiveInputs = true;
    this.registerSecret(value, inferSecretTag(fieldName, domHint));
    return true;
  }

  private getDynamicRules(): DynamicRule[] {
    if (!this.sortedRulesCache) {
      this.sortedRulesCache = Array.from(this.registered.values()).sort(
        (a, b) => b.pattern.source.length - a.pattern.source.length,
      );
    }
    return this.sortedRulesCache;
  }

  /**
   * Masks only the secret values recorded in this run (password, card, OTP...); doesn't touch the
   * general rules. For the page view sent to the model: the agent shouldn't see the password it typed back on the page.
   */
  maskRegistered(text: string): string {
    if (!text) return text;
    let out = text;
    for (const rule of this.getDynamicRules())
      out = applyRegex(out, rule.pattern, rule.replacement).text;
    return out;
  }

  /** Cleans text of both dynamic run secrets and the general PII/token rules. */
  scrub(text: string): string {
    if (!text) return text;
    let out = text;
    for (const rule of this.getDynamicRules()) {
      const res = applyRegex(out, rule.pattern, rule.replacement);
      out = res.text;
      this.redactionCount += res.count;
    }
    const stateless = scrubStatelessWithCount(out);
    this.redactionCount += stateless.count;
    return stateless.text;
  }

  /** Scrubs all sensitive values in any object, array or `tool_use` block tree. */
  scrubValue<T>(value: T, seen = new WeakSet<object>()): T {
    if (typeof value === "string") {
      return this.scrub(value) as T;
    }
    if (!value || typeof value !== "object") {
      return value;
    }
    if (seen.has(value)) return value;
    seen.add(value);

    if (Array.isArray(value)) {
      return value.map((item) => this.scrubValue(item, seen)) as T;
    }
    if (!isPlainObject(value)) {
      return value;
    }

    // Anthropic `tool_use` blocks or tool input: mask the `value` field if the fill target is sensitive
    const maybeToolUse = value as Record<string, unknown>;
    if (
      maybeToolUse.type === "tool_use" &&
      maybeToolUse.name === "fill" &&
      isPlainObject(maybeToolUse.input)
    ) {
      const toolInput = maybeToolUse.input;
      if (toolInput.name != null && toolInput.value != null) {
        const fieldName = String(toolInput.name);
        const rawVal = String(toolInput.value);
        this.registerSensitiveFill(fieldName, rawVal);
      }
      const maskedFill = sanitizeToolInput("fill", toolInput);
      const copy: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(maybeToolUse)) {
        copy[k] = k === "input" ? this.scrubValue(maskedFill, seen) : this.scrubValue(v, seen);
      }
      return copy as T;
    }

    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(maybeToolUse)) {
      if (
        typeof v === "string" &&
        SENSITIVE_OBJECT_KEY_RE.test(k) &&
        v &&
        !ALREADY_MASKED_RE.test(v)
      ) {
        if (/^(?:cardNumber|card_number|pan)$/i.test(k)) {
          out[k] = placeholderForTag("card", v);
        } else if (/^(?:cvc|cvv)$/i.test(k)) {
          out[k] = placeholderForTag("cvc", v);
        } else if (/^otp$/i.test(k)) {
          out[k] = placeholderForTag("otp", v);
        } else {
          out[k] = "[REDACTED_SECRET]";
        }
        this.redactionCount += 1;
      } else {
        out[k] = this.scrubValue(v, seen);
      }
    }
    return out as T;
  }

  /** Cleans the recorded step array in place; the last line of defense at the end of the run. */
  scrubSteps(steps: StepResult[]): void {
    for (const step of steps) {
      if (step.input) {
        const cleanedInput =
          step.action === "fill" ? sanitizeToolInput("fill", step.input) : step.input;
        step.input = this.scrubValue(cleanedInput);
      }
      step.detail = this.scrub(step.detail);
    }
  }
}
