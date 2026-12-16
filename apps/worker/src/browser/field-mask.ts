/**
 * Sensitive field mask: password, card, CVC and verification code fields can't be read in videos and
 * screenshots. A script running in the page finds the field and, once a value is typed, puts an
 * `!important` style directly on it; so CSP can't block it and the site's own styles can't override it.
 *
 * - Recognition: type, autocomplete, name, id, label, placeholder, aria-label (rules shared with scrub.ts).
 * - Memory: a field that was sensitive once stays sensitive on that page ("show password" changes the
 *   type); other fields carrying the same value and text showing the value (card preview) are covered too.
 * - Shadow DOM: open ones are scanned, closed ones are caught when created.
 *
 * Only the appearance changes: values and the accessibility tree the agent sees stay the same. Known
 * limits: canvas, CSS-generated content, a value shown again on another page, closed shadow DOM created
 * declaratively and (in videos) sandboxed iframes closed to scripts.
 *
 * Emails and phone numbers in page text are covered too (PII_SCRIPT). Filled email and phone fields
 * (e.g. a profile page) are covered entirely: inputs and textareas whose type or autocomplete is
 * email/phone, or whose value contains an email address or phone number. Empty fields stay visible.
 */
import type { BrowserContext, Frame, Locator, Page } from "playwright";
import {
  CARD_HOLDER_RE,
  EXCLUDED_FIELD_RE,
  NON_SECRET_CC_TOKENS,
  SENSITIVE_FIELD_WORDS,
} from "../privacy/scrub";

/** Fields known regardless of name; in screenshots the Playwright mask covers them too. */
export const SENSITIVE_SCREENSHOT_SELECTOR = [
  'input[type="password"]',
  'input[autocomplete="one-time-code"]',
  'input[autocomplete^="cc-"]',
  'input[name*="card" i]',
  'input[name*="kart" i]',
  'input[name*="cvc" i]',
  'input[name*="cvv" i]',
  'input[name*="password" i]',
  'input[name*="sifre" i]',
  'input[name*="parola" i]',
  'input[name*="otp" i]',
  'input[name*="pin" i]',
].join(", ");

// In images "code" alone isn't enough (country code, product code): over-masking hides visual bugs
const IMAGE_FIELD_WORDS = [
  ...SENSITIVE_FIELD_WORDS.filter((w) => w !== "code" && w !== "kod"),
  "passwd|pwd|passcode|pass code|passphrase",
  "(?:verif|security|confirm|auth|one.?time|sms|2fa|mfa|login|access|doğrulama|dogrulama|onay|tek kullan|giriş)[^]{0,30}(?:code|kod)",
].join("|");

/** Email address (same rule in page text and field values). */
const PII_EMAIL_RE =
  /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63})*\.[A-Za-z]{2,24}/;
/**
 * Phone: a number starting with + or 0, or a mobile number with separators. A match must have 10-15
 * digits (not an order number, price or date); this is checked separately.
 */
const PII_PHONE_RE =
  /(?<![\w+])(?:(?:\+\d{1,3}|0(?=[1-9]))[\s.-]?\(?\d{2,4}\)?(?:[\s.-]?\d{2,4}){2,4}|\(?5\d{2}\)?[\s.-]\d{3}[\s.-]?\d{2}[\s.-]?\d{2})(?!\w)/;

// Plain script as text: tsx/esbuild adds __name to inner functions, which doesn't exist in the browser
const SCRIPT = `(() => {
  try {
    const KEY = Symbol.for("detectline.mask");
    // A new window or iframe can reuse the first blank document's window: the installed script
    // starts watching the new document too
    if (window[KEY]) return window[KEY].start();
    const SELECTOR = ${JSON.stringify(SENSITIVE_SCREENSHOT_SELECTOR)};
    const FIELDS = "input, textarea, [contenteditable]:not([contenteditable=false])";
    const WORDS = new RegExp(${JSON.stringify(IMAGE_FIELD_WORDS)}, "i");
    const EXCLUDED = new RegExp(${JSON.stringify(EXCLUDED_FIELD_RE.source)}, "i");
    const HOLDER = new RegExp(${JSON.stringify(CARD_HOLDER_RE.source)}, "i");
    const CC_OK = new Set(${JSON.stringify([...NON_SECRET_CC_TOKENS])});
    const NOT_TEXT = /^(?:checkbox|radio|button|submit|reset|image|file|hidden|range|color)$/;
    const MASK = [
      ["color", "transparent"], ["-webkit-text-fill-color", "transparent"], ["text-shadow", "none"],
      ["caret-color", "transparent"], ["background", "#000"], ["transition", "none"],
      ["-webkit-text-stroke-width", "0px"], ["-webkit-text-security", "disc"],
    ];
    const EMAIL = new RegExp(${JSON.stringify(PII_EMAIL_RE.source)});
    const PHONE = new RegExp(${JSON.stringify(PII_PHONE_RE.source)}, "g");
    const MAX_REPAINTS = 200;
    const roots = new Set();
    const fields = new WeakSet();
    const secrets = new Map();
    const painted = new WeakMap();

    const valueOf = (el) => String(("value" in el ? el.value : el.textContent) || "");
    const words = (s) => String(s || "").slice(0, 200).replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_\\-.\\[\\]]+/g, " ");
    const known = new Map();
    const named = (n) => {
      if (!n) return false;
      const key = n.slice(0, 200);
      let hit = known.get(key);
      if (hit === undefined) {
        const t = words(key);
        hit = WORDS.test(t) && !EXCLUDED.test(t) && !HOLDER.test(t);
        if (known.size > 2000) known.clear();
        known.set(key, hit);
      }
      return hit;
    };
    // el.labels walks the whole document for every field: labels are collected once per root
    const labelsOf = (root) => {
      const out = new Map();
      for (const l of root.querySelectorAll("label[for]")) out.set(l.htmlFor, (out.get(l.htmlFor) || "") + " " + l.textContent);
      return out;
    };
    const sensitive = (el, labels) => {
      if (fields.has(el)) return true;
      if (el.tagName === "INPUT" && NOT_TEXT.test(el.type)) return false;
      if (el.type === "password") return true;
      const ac = String(el.getAttribute("autocomplete") || "").toLowerCase().split(/\\s+/);
      if (ac.includes("one-time-code")) return true;
      if (ac.some((t) => t.startsWith("cc-") && !CC_OK.has(t))) return true;
      const names = ["name", "id", "placeholder", "aria-label", "title"].map((a) => el.getAttribute(a));
      const root = el.getRootNode();
      for (const id of String(el.getAttribute("aria-labelledby") || "").split(/\\s+/)) {
        const l = id && root.getElementById ? root.getElementById(id) : null;
        if (l) names.push(l.textContent);
      }
      if (el.id) names.push(labels.get(el.id));
      const wrap = el.closest("label");
      if (wrap) names.push(wrap.textContent);
      return names.some(named);
    };

    // A filled email/phone field: its value isn't searched for on the page (PII_SCRIPT covers the text)
    const personal = (el, v) => {
      if (el.tagName !== "INPUT" && el.tagName !== "TEXTAREA") return false;
      if (v.trim().length < 4) return false;
      if (el.type === "email" || el.type === "tel") return true;
      const ac = String(el.getAttribute("autocomplete") || "").toLowerCase().split(/\\s+/);
      if (ac.some((t) => t === "email" || t.startsWith("tel"))) return true;
      if (EMAIL.test(v)) return true;
      PHONE.lastIndex = 0;
      for (let m; (m = PHONE.exec(v)); ) {
        const digits = m[0].replace(/\\D/g, "").length;
        if (digits >= 10 && digits <= 15) return true;
      }
      return false;
    };

    const paintOne = (el) => {
      const svg = el.namespaceURI === "http://www.w3.org/2000/svg";
      const rules = svg ? [["visibility", "hidden"]] : MASK;
      const n = painted.get(el) || 0;
      if (n > 0 && rules.slice(0, 5).every(([k]) => el.style.getPropertyPriority(k === "background" ? "background-color" : k) === "important")) return;
      if (n >= MAX_REPAINTS) return;
      painted.set(el, n + 1);
      for (const [k, v] of rules) el.style.setProperty(k, v, "important");
    };
    const paint = (el) => {
      paintOne(el);
      for (const c of el.querySelectorAll("*")) if (c.style) paintOne(c);
    };

    // A shown value: short values (and short numbers) mix with ordinary text, so it must be a separate word
    const compact = (s) => s.replace(/[\\s\\-]+/g, "");
    const shows = (text, secret) => {
      const c = compact(secret);
      if (c.length < 4 || (/^\\d+$/.test(c) && c.length < 6)) return false;
      if (c.length >= 8) return compact(text).includes(c);
      const at = text.indexOf(secret);
      const edge = (ch) => !ch || !/[\\p{L}\\p{N}]/u.test(ch);
      return at >= 0 && edge(text[at - 1]) && edge(text[at + secret.length]);
    };
    const values = () => new Set(secrets.values());
    const checkText = (node, vals) => {
      let el = node.parentElement;
      for (let i = 0; el && i < 4 && el !== document.body; i++, el = el.parentElement) {
        if (/^(?:SCRIPT|STYLE|NOSCRIPT|TEMPLATE|OPTION|TEXTAREA)$/i.test(el.tagName)) return;
        // The text of large containers is never read (tables, lists)
        if (el.childElementCount > 24) return;
        const text = el.textContent || "";
        if (text.length > 300) return;
        for (const v of vals) if (shows(text, v)) return paint(el);
      }
    };
    const checkTexts = (top, vals) => {
      if (vals.size === 0) return;
      if (top.nodeType === 3) return checkText(top, vals);
      const w = document.createTreeWalker(top, NodeFilter.SHOW_TEXT);
      for (let n = w.nextNode(); n; n = w.nextNode()) if (n.nodeValue.trim()) checkText(n, vals);
    };

    const alive = (root) => root === document || Boolean(root.host && root.host.isConnected);
    /** Fields are rechecked; if a new value appeared, text on the page is scanned too. */
    const sweepFields = () => {
      let changed = false;
      const all = [];
      const labels = new Map();
      for (const root of roots) {
        if (!alive(root)) continue;
        const found = root.querySelectorAll(FIELDS);
        if (!found.length) continue;
        all.push(...found);
        labels.set(root, labelsOf(root));
      }
      for (const el of all) {
        // Broad name matches of the selector (e.g. "pin" inside "shipping") cover the field, but its
        // value isn't searched for on the page: so ordinary text like an address isn't covered
        if (!sensitive(el, labels.get(el.getRootNode()) || labels)) continue;
        fields.add(el);
        const v = valueOf(el);
        if (!v || secrets.get(el) === v) continue;
        secrets.set(el, v);
        if (secrets.size > 50) secrets.delete(secrets.keys().next().value);
        changed = true;
      }
      const vals = values();
      for (const el of all) {
        const v = valueOf(el);
        if (!v || (el.tagName === "INPUT" && NOT_TEXT.test(el.type))) continue;
        if (!fields.has(el) && v.length >= 4 && vals.has(v)) fields.add(el);
        if (fields.has(el) || el.matches(SELECTOR) || personal(el, v)) paint(el);
      }
      return changed;
    };
    const sweep = () => {
      discover(document);
      sweepFields();
      const vals = values();
      for (const root of roots) if (alive(root)) checkTexts(root, vals);
    };
    const onMutations = (records) => {
      try {
        listen(document);
        for (const r of records) for (const n of r.addedNodes) if (n.nodeType === 1) discover(n);
        if (sweepFields()) {
          const vals = values();
          for (const root of roots) if (alive(root)) checkTexts(root, vals);
          return;
        }
        const vals = values();
        if (vals.size === 0) return;
        for (const r of records) {
          if (r.type === "characterData") checkTexts(r.target, vals);
          for (const n of r.addedNodes) if (n.isConnected) checkTexts(n, vals);
          if (r.type === "attributes" && r.attributeName === "style" && painted.has(r.target)) paintOne(r.target);
        }
      } catch {}
    };
    const onInput = () => {
      try {
        if (!sweepFields()) return;
        const vals = values();
        for (const root of roots) if (alive(root)) checkTexts(root, vals);
      } catch {}
    };
    // document.open() removes listeners on the document and window: they're re-added on every change
    // (the same function isn't added twice)
    const listen = (root) => {
      const target = root === document ? window : root;
      for (const t of ["input", "change"]) target.addEventListener(t, onInput, true);
    };
    const watch = (root) => {
      if (roots.has(root)) return;
      roots.add(root);
      new MutationObserver(onMutations).observe(root, {
        childList: true, subtree: true, characterData: true, attributes: true,
        attributeFilter: ["type", "name", "id", "autocomplete", "placeholder", "aria-label", "style", "value"],
      });
      listen(root);
    };
    function discover(top) {
      if (top.shadowRoot && !roots.has(top.shadowRoot)) { watch(top.shadowRoot); discover(top.shadowRoot); }
      for (const el of top.querySelectorAll("*")) {
        if (el.shadowRoot && !roots.has(el.shadowRoot)) { watch(el.shadowRoot); discover(el.shadowRoot); }
      }
    }

    const safeSweep = () => { try { sweep(); } catch {} };
    function start() {
      watch(document);
      document.addEventListener("DOMContentLoaded", safeSweep);
      window.addEventListener("load", safeSweep);
      safeSweep();
    }

    const attach = Element.prototype.attachShadow;
    Element.prototype.attachShadow = function attachShadow(init) {
      const root = attach.call(this, init);
      try { watch(root); } catch {}
      return root;
    };
    Object.defineProperty(window, KEY, { value: Object.freeze({ has: (el) => painted.has(el), sweep, start }) });
    start();
  } catch {}
})();`;

/**
 * Email addresses and phone numbers in page text (e.g. a customer list in an admin panel) can't be read
 * in videos and screenshots either. The DOM isn't touched: matching text ranges are painted over with
 * the CSS Custom Highlight API; the site's scripts, the accessibility tree the agent sees and visual
 * measurements (overflow, hidden text) stay the same. Changes are scanned with a MutationObserver
 * before painting. Field values (inputs) are covered separately in SCRIPT. Known limits: shadow DOM,
 * text split across several elements.
 */
const PII_SCRIPT = `(() => {
  try {
    const KEY = Symbol.for("detectline.pii");
    if (window[KEY]) return window[KEY].start();
    if (typeof CSS === "undefined" || !CSS.highlights || typeof Highlight === "undefined") return;
    const NAME = "detectline-pii";
    const EMAIL = new RegExp(${JSON.stringify(PII_EMAIL_RE.source)}, "g");
    // 10-15 digits are checked separately (PII_PHONE_RE)
    const PHONE = new RegExp(${JSON.stringify(PII_PHONE_RE.source)}, "g");
    const SKIP = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEXTAREA", "TEMPLATE"]);
    const MAX_NODES = 20000;
    const docs = new WeakSet();
    const accept = (n) =>
      !n.parentElement || SKIP.has(n.parentElement.tagName) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT;
    // The stylesheet is tied to the document and document.open() can drop it: checked on every scan
    const sheets = new WeakMap();
    const RULE = "::highlight(" + NAME + ") { color: transparent; background-color: #000; text-shadow: none; text-decoration: none; }";
    // repaint: WebKit doesn't repaint when a highlight changes (the old frame stays); it repaints when
    // the style list is reassigned. The site doesn't see this (the DOM isn't touched)
    const ensureSheet = (repaint) => {
      try {
        let sheet = sheets.get(document);
        if (!sheet) {
          sheet = new CSSStyleSheet();
          sheet.replaceSync(RULE);
          sheets.set(document, sheet);
        }
        const others = document.adoptedStyleSheets.filter((x) => x !== sheet);
        if (repaint || others.length === document.adoptedStyleSheets.length) {
          document.adoptedStyleSheets = [...others, sheet];
        }
      } catch {}
    };
    // A single Highlight is reused; only updated when the masked ranges change
    const hl = new Highlight();
    hl.priority = 1000;
    const ids = new WeakMap();
    let nextId = 0;
    const idOf = (n) => {
      if (!ids.has(n)) ids.set(n, ++nextId);
      return ids.get(n);
    };
    let lastSig = "";
    const sweep = () => {
      const root = document.body || document.documentElement;
      if (!root) return;
      const ranges = [];
      const sig = [];
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, { acceptNode: accept });
      let node;
      let count = 0;
      while ((node = walker.nextNode()) && count++ < MAX_NODES) {
        const text = node.data;
        if (text.length < 6 || !/[@\\d]/.test(text)) continue;
        for (const re of [EMAIL, PHONE]) {
          re.lastIndex = 0;
          let m;
          while ((m = re.exec(text))) {
            if (re === PHONE) {
              const digits = m[0].replace(/\\D/g, "").length;
              if (digits < 10 || digits > 15) continue;
            }
            const r = new Range();
            r.setStart(node, m.index);
            r.setEnd(node, m.index + m[0].length);
            ranges.push(r);
            sig.push(idOf(node) + ":" + m.index + ":" + m[0].length);
          }
        }
      }
      const key = sig.join(",");
      const changed = key !== lastSig || CSS.highlights.get(NAME) !== hl;
      if (changed) {
        lastSig = key;
        hl.clear();
        for (const r of ranges) hl.add(r);
        CSS.highlights.set(NAME, hl);
      }
      ensureSheet(changed);
    };
    const safeSweep = () => {
      try {
        sweep();
      } catch {}
    };
    const start = () => {
      if (docs.has(document)) return;
      docs.add(document);
      // The observer runs before painting: a newly arrived number isn't visible for even one frame
      new MutationObserver(safeSweep).observe(document, { childList: true, subtree: true, characterData: true });
      safeSweep();
    };
    window[KEY] = { start, sweep: safeSweep };
    start();
  } catch {}
})();`;

// In videos empty fields are covered too (as before): the first layer, as a style
const VIDEO_CSS = `${SENSITIVE_SCREENSHOT_SELECTOR} {
  color: transparent !important;
  -webkit-text-fill-color: transparent !important;
  text-shadow: none !important;
  caret-color: transparent !important;
  background: #000 !important;
}`;

const VIDEO_SCRIPT = `(() => {
  const css = ${JSON.stringify(VIDEO_CSS)};
  function add() {
    const root = document.head || document.documentElement;
    if (!root || document.querySelector("style[data-detectline-mask]")) return;
    const style = document.createElement("style");
    style.setAttribute("data-detectline-mask", "");
    style.textContent = css;
    root.appendChild(style);
  }
  document.addEventListener("DOMContentLoaded", add);
  new MutationObserver(add).observe(document, { childList: true, subtree: true });
  add();
})();`;

/** Installs the mask on every page and iframe of the context. */
export async function installFieldMask(
  context: BrowserContext,
  opts: { video: boolean },
): Promise<void> {
  const content = opts.video
    ? `${SCRIPT}
${PII_SCRIPT}
${VIDEO_SCRIPT}`
    : `${SCRIPT}
${PII_SCRIPT}`;
  await context.addInitScript({ content });
  // In Chromium, if a popup reuses the first blank document's window, the init script doesn't run in
  // the new document: installed separately after navigation (a second install is harmless)
  const install = (frame: Frame) => void frame.evaluate(content).catch(() => {});
  context.on("page", (page) => {
    page.on("framenavigated", install);
    for (const frame of page.frames()) install(frame);
  });
}

const VERIFY_TIMEOUT_MS = 3_000;
// Installed before the screenshot in documents where the script doesn't run (error pages, sandboxed iframes)
const VERIFY = `(() => {
  ${SCRIPT}
  ${PII_SCRIPT}
  const mask = window[Symbol.for("detectline.mask")];
  if (!mask) return false;
  mask.sweep();
  window[Symbol.for("detectline.pii")]?.sweep();
  return true;
})()`;

/** Whether the mask is running in the frame (runs and refreshes it). */
async function verifyFrame(frame: Frame): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<boolean>((r) => {
    timer = setTimeout(() => r(false), VERIFY_TIMEOUT_MS);
  });
  const attempt = () => frame.evaluate(VERIFY).then((ok) => ok === true);
  try {
    // If the frame navigated away right then, try once more
    return await Promise.race([attempt().catch(attempt), timeout]);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Before a screenshot, refreshes the mask in every frame and returns the elements Playwright should
 * cover: known sensitive fields and iframes whose mask couldn't be verified (all of them at that level).
 * Throws if the main page can't be verified; no screenshot should be taken.
 */
export async function screenshotMasks(page: Page): Promise<Locator[]> {
  const frames = page.frames().filter((f) => !f.isDetached());
  const checked = await Promise.all(
    frames.map(async (frame) => ({ frame, ok: await verifyFrame(frame) })),
  );
  const masks: Locator[] = [];
  for (const { frame, ok } of checked) {
    if (ok) {
      masks.push(frame.locator(SENSITIVE_SCREENSHOT_SELECTOR));
      continue;
    }
    if (frame.isDetached()) continue;
    const parent = frame.parentFrame();
    if (!parent) throw new Error("Sensitive fields could not be masked, no screenshot taken");
    // All iframes in the parent frame are covered (which one it is may not be safely distinguishable)
    masks.push(parent.locator("iframe, frame"));
  }
  return masks;
}
