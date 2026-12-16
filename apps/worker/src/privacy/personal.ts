/**
 * Personal data scrubbing for the training trace.
 *
 * Test reports (PR comment, dashboard) don't go through this layer: it's useful for the developer to see
 * things like "which email signed up". Training data doesn't keep email, phone, full name or address:
 * - every text shaped like an email or phone number is masked,
 * - values the agent typed into personal data fields (name, address, city, phone, email...) are masked
 *   everywhere during the run,
 * - values inside such fields in the page view are masked.
 * A name/address appearing as plain text outside a field (e.g. "Delivery: Ali Veli, Kadıköy") can't be
 * recognized by shape; it's only caught if it matches a value the agent typed.
 */
import type { StepResult } from "@detectline/shared";

// Lengths are capped: unbounded repetition would take quadratic time on long text without @
const EMAIL_RE = /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,24}/g;
const PHONE_RES = [
  // +90 532 123 45 67, +1 (415) 555-0100, +44 20 7946 0958
  /\+\d{1,3}[\s.-]?\(?\d{1,4}\)?(?:[\s.-]?\d{2,4}){2,4}\b/g,
  // 0532 123 45 67, 05321234567, (0532) 123 45 67
  /(?<![\d.,$€₺£])\(?0?5\d{2}\)?[\s.-]?\d{3}[\s.-]?\d{2}[\s.-]?\d{2}(?![\d.,])/g,
  // (415) 555-0100, 415-555-0100
  /\(\d{3}\)\s?\d{3}-\d{4}\b|(?<![\d-])\d{3}-\d{3}-\d{4}\b/g,
];

const PERSONAL_FIELD_RE =
  /\b(?:name|first|last|surname|full\s*name|given|family|ad|adı|adi|soyad|soyadı|soyadi|ad\s*soyad|isim|address|adres|street|sokak|cadde|mahalle|apartment|apt|daire|city|şehir|sehir|il|ilçe|ilce|district|state|province|zip|postal|posta\s*kodu|phone|mobile|tel|telefon|gsm|cep|e-?mail|e-?posta|eposta)\b/i;
// Fields like "Product name" and "Coupon code" aren't personal
const NOT_PERSONAL_RE =
  /product|ürün|urun|coupon|kupon|promo|discount|indirim|search|ara\b|company|şirket|firma|card|kart/i;

export function isPersonalField(label: string): boolean {
  const l = label.toLocaleLowerCase("tr-TR");
  return PERSONAL_FIELD_RE.test(l) && !NOT_PERSONAL_RE.test(l);
}

const ARIA_FIELD_LINE_RE =
  /^([ \t]*-\s+(?:textbox|searchbox|combobox)\s+"([^"]+)"(?:\s+\[[^\]]+\])*:\s*)(.+)$/gm;

const escapeRegex = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export class PersonalDataScrubber {
  private readonly values: RegExp[] = [];
  count = 0;

  /** Records a value the agent typed into a personal data field. */
  register(fieldName: string, value: string): void {
    const v = value.trim();
    if (v.length < 3 || !isPersonalField(fieldName)) return;
    // Match on word boundaries: the value "Ali" shouldn't be masked inside "Alişveriş"
    this.values.push(new RegExp(`(?<![\\p{L}\\d])${escapeRegex(v)}(?![\\p{L}\\d])`, "giu"));
  }

  /** Records the personal values in the run's `fill` steps. */
  registerSteps(steps: StepResult[]): void {
    for (const s of steps) {
      if (s.action !== "fill" || !s.input) continue;
      const name = s.input.name;
      const value = s.input.value;
      if (typeof name === "string" && typeof value === "string") this.register(name, value);
    }
  }

  scrub(text: string): string {
    if (!text) return text;
    let out = text;
    const rep = (re: RegExp, by: string | ((...a: string[]) => string)) => {
      out = out.replace(re, (...args) => {
        const m = args[0] as string;
        const next =
          typeof by === "function" ? (by as (...a: string[]) => string)(...(args as string[])) : by;
        if (next !== m) this.count += 1;
        return next;
      });
    };
    for (const re of this.values) rep(re, "[REDACTED_PII]");
    rep(EMAIL_RE, "[REDACTED_EMAIL]");
    for (const re of PHONE_RES) rep(re, "[REDACTED_PHONE]");
    rep(ARIA_FIELD_LINE_RE, (full, prefix, label, val) =>
      isPersonalField(label) && val.trim() && !val.includes("[REDACTED")
        ? `${prefix}[REDACTED_PII]`
        : full,
    );
    return out;
  }

  /** Masks every string in the object tree and the `fill` values typed into personal fields. */
  scrubValue<T>(value: T): T {
    if (typeof value === "string") return this.scrub(value) as T;
    if (Array.isArray(value)) return value.map((v) => this.scrubValue(v)) as T;
    if (!value || typeof value !== "object") return value;
    const obj = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) out[k] = this.scrubValue(v);
    // fill decisions: { name: "Full name", value: "..." }
    if (
      typeof out.name === "string" &&
      typeof out.value === "string" &&
      isPersonalField(out.name)
    ) {
      out.value = "[REDACTED_PII]";
    }
    return out as T;
  }
}
