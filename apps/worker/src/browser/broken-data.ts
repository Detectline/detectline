/**
 * Broken data: values the user sees on the page that the software printed by mistake ("NaN TL",
 * "Hello undefined", "[object Object]", "{{user.name}}", "Ã¼"). Only measured and written to the
 * training trace; the model doesn't see it and it doesn't change the test result. Whether to show it
 * will be decided with beta data, so avoiding false alarms matters more than not missing any:
 *
 * - Only visible text; code blocks, inputs and editable areas aren't checked.
 * - NaN / undefined / null / Infinity appear in normal sentences too: only counted in place of data
 *   (alone, after a label, next to a number or currency).
 * - If the same text also appears in a code block on the page, the page is describing it: not counted.
 * - Templates that flash while the app loads don't count: they must still be there shortly after.
 */
import type { Page } from "playwright";
import type { BrokenDataKind } from "@detectline/shared";

/** The longest text kept before masking; shortened further in the trace (training/trace.ts). */
const CONTEXT_CHARS = 150;
/** Values ambiguous on their own are only looked for in texts this short. */
const MAX_DATA_TEXT = 80;
/** So texts that appear and vanish while the app loads are filtered out. */
const CONFIRM_DELAY_MS = 300;
/** A stuck page shouldn't hold the run. */
const TIMEOUT_MS = 1_000;

export interface BrokenData {
  kind: BrokenDataKind;
  /** The broken part (e.g. "NaN"). */
  token: string;
  /** The text with its surroundings; unmasked. */
  text: string;
}

/** A candidate from the page: the element's text and, if the element is very short, the line it sits in. */
export interface Candidate {
  text: string;
  line?: string;
  /** May be a form validation message (form, alert). */
  message?: boolean;
}

const CURRENCY = "(?:[$€£₺¥₽]|TL|TRY|USD|EUR|GBP)";
const UNIT = `(?:${CURRENCY}|%|x|×|adet|items?|pcs|kg|km)`;
const GREETING =
  "(?:hello|hi|hey|welcome(?: back)?|dear|merhaba|selam|hoş ?geldin(?:iz)?|sayın|sevgili)";

/** Is the value (NaN, undefined...) standing in place of data? */
function inDataPlace(token: string, text: string): boolean {
  const t = text.trim();
  if (t.length > MAX_DATA_TEXT) return false;
  const any = (...patterns: string[]) => patterns.some((p) => new RegExp(p, "iu").test(t));
  // Next to a currency, percent or quantity: "NaN TL", "$NaN", "%NaN", "undefined x 2"
  if (
    any(
      `(?<![\\p{L}\\d])${CURRENCY}\\s?-?${token}(?![\\p{L}\\d])`,
      `%-?${token}(?![\\p{L}\\d])`,
      `(?<![\\p{L}\\d])${token}\\s?${UNIT}(?![\\p{L}])`,
    )
  ) {
    return true;
  }
  if (token === "Infinity") return false;
  return any(
    // Alone or repeating itself: "NaN", "undefined undefined", "NaN/NaN/NaN"
    `^\\(?${token}(?:[\\s./:,-]+${token})*\\)?$`,
    // After a label: "Total: NaN"
    `^[^:]{1,40}:\\s*${token}$`,
    // With a number: "NaN / 5", "3 of undefined"
    `(?<![\\p{L}\\d])${token}\\s?/\\s?\\d`,
    `\\d\\s?(?:/|of)\\s?${token}(?![\\p{L}\\d])`,
    // "Hello undefined"
    `^${GREETING},?\\s+${token}(?:\\s+${token})?\\s*[!.,]?$`,
  );
}

/** The first broken part in the text; null if none. */
export function classifyBrokenData(c: Candidate): { kind: BrokenDataKind; token: string } | null {
  const { text } = c;
  const find = (re: RegExp) => re.exec(text)?.[0];

  const encoding = find(/�|[ÃÂ][¡-¿]|Ä[±°Ÿž]|Å[Ÿž]|â€[™œž“”¢\u009D]/u);
  if (encoding) return { kind: "encoding", token: encoding };
  const object = find(/\[object [A-Z][A-Za-z]*\]/);
  if (object) return { kind: "object", token: object };
  const template = find(/\{\{\s*[\w$.[\]()|'" ]{1,60}\s*\}\}|\$\{[\w$.[\]()]{1,60}\}/);
  if (template && /[A-Za-z_]/.test(template)) return { kind: "template", token: template };
  // Not validation messages like "Invalid date format": the exact spelling, nothing after it
  if (!c.message) {
    const date = find(/(?<![\p{L}\d])Invalid Date(?!\s*\p{L})(?![\p{L}\d])/u);
    if (date) return { kind: "invalid_date", token: date };
  }
  for (const token of ["NaN", "undefined", "null", "Infinity"] as const) {
    if (!new RegExp(`(?<![\\p{L}\\d_])${token}(?![\\p{L}\\d_])`, "u").test(text)) continue;
    if (!inDataPlace(token, c.line ?? text)) continue;
    return { kind: token === "NaN" || token === "Infinity" ? "number" : "empty", token };
  }
  return null;
}

// The script is plain text: tsx/esbuild adds __name to inner functions, which doesn't exist in the browser
const SCRIPT = `(() => {
  const ANY = /\\uFFFD|[\\u00C3\\u00C2][\\u00A1-\\u00BF]|\\u00C4[\\u00B1\\u00B0\\u0178\\u017E]|\\u00C5[\\u0178\\u017E]|\\u00E2\\u20AC|\\[object |\\{\\{|\\$\\{|Invalid Date|NaN|undefined|null|Infinity/;
  const SKIP = "script,style,noscript,template,input,textarea,select,option,iframe,code,pre,kbd,samp,[contenteditable]:not([contenteditable=false])";
  const squash = (s) => s.replace(/\\s+/g, " ").trim();
  const out = [];
  let code = "";
  let checked = 0;
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width <= 2 || r.height <= 2) return false;
    for (let n = el; n; n = n.parentElement || (n.getRootNode() && n.getRootNode().host)) {
      const s = getComputedStyle(n);
      if (s.visibility === "hidden" || s.display === "none" || Number(s.opacity) < 0.1) return false;
    }
    return true;
  };
  const cut = (s) => {
    const m = ANY.exec(s);
    if (!m || s.length <= ${CONTEXT_CHARS * 2}) return s.slice(0, ${CONTEXT_CHARS * 2});
    return s.slice(Math.max(0, m.index - ${CONTEXT_CHARS}), m.index + ${CONTEXT_CHARS});
  };
  const scan = (root) => {
    for (const el of root.querySelectorAll("*")) {
      if (checked++ > 20000 || out.length >= 50) return;
      if (el.shadowRoot) scan(el.shadowRoot);
      if (/^(CODE|PRE|KBD|SAMP)$/.test(el.tagName) && code.length < 20000) code += " " + el.textContent.slice(0, 5000);
      let own = "";
      for (const c of el.childNodes) if (c.nodeType === 3) own += c.data;
      if (!ANY.test(own)) continue;
      if (el.closest(SKIP) || !visible(el)) continue;
      own = squash(own);
      // "₺<span>NaN</span>": if the value is alone in an element, its line is checked
      let line;
      const parent = el.parentElement;
      if (own.length <= 20 && parent && parent !== document.body) {
        const t = squash(parent.innerText || "");
        if (t.length <= ${MAX_DATA_TEXT}) line = t;
      }
      out.push({
        text: cut(own),
        line,
        message: !!el.closest("form,label,[role=alert],[role=status],[aria-live]"),
      });
    }
  };
  if (document.body) scan(document.body);
  return { out, code };
})()`;

async function scan(page: Page): Promise<BrokenData[]> {
  const { out, code } = (await page.evaluate(SCRIPT)) as { out: Candidate[]; code: string };
  const found: BrokenData[] = [];
  for (const c of out) {
    // If the element consists only of the value, itself first, then its line
    const hit =
      classifyBrokenData({ ...c, line: undefined }) ?? (c.line ? classifyBrokenData(c) : null);
    if (!hit || code.includes(hit.token)) continue;
    found.push({ ...hit, text: c.line ?? c.text });
  }
  return found;
}

async function measure(page: Page): Promise<BrokenData[]> {
  const first = await scan(page);
  if (first.length === 0) return [];
  await new Promise((r) => setTimeout(r, CONFIRM_DELAY_MS));
  const again = await scan(page);
  return first.filter((f) => again.some((a) => a.kind === f.kind && a.token === f.token));
}

/** Broken data on the page. Empty if it can't be measured or takes too long. */
export async function findBrokenData(page: Page): Promise<BrokenData[]> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<BrokenData[]>((resolve) => {
    timer = setTimeout(() => resolve([]), TIMEOUT_MS);
  });
  try {
    return await Promise.race([measure(page).catch(() => []), late]);
  } finally {
    clearTimeout(timer);
  }
}
