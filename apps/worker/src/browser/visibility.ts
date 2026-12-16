/**
 * Invisible text: text that's on the page but the user can't read. The text view (accessibility tree)
 * shows it like normal text; in the eval the agent never caught a "white on white" total. The browser
 * measures it exactly:
 *
 * - Contrast: if the WCAG contrast ratio between the text color and the first solid background behind
 *   it is below LOW_CONTRAST (1:1 is the same color; below 1.5 is nearly unreadable). If the background
 *   has an image or gradient the color can't be known and it isn't measured.
 * - Covered: at the text's center point the topmost element isn't the text itself but another in-flow
 *   (not fixed/sticky) element. Fixed headers and cookie banners don't count.
 *
 * Only text that takes space on screen, isn't hidden and is in the page's own document is checked.
 */
import type { Page } from "playwright";

export const LOW_CONTRAST = 1.5;
const MAX_REPORTED = 5;
const MAX_TEXT_CHARS = 60;

export interface HiddenText {
  text: string;
  reason: "contrast" | "covered";
  /** contrast: the ratio (e.g. 1.0) */
  ratio?: number;
}

/** The visibility line in the view (the worker's measurement, not the page's text). */
export const VISIBILITY_LINE_RE = /^Visibility: .*\n/m;

// The script is plain text: tsx/esbuild adds __name to inner functions, which doesn't exist in the browser
const SCRIPT = `(() => {
  const LOW = ${LOW_CONTRAST};
  const MAX_EL = 4000;
  const parse = (c) => {
    const m = c && c.match(/rgba?\\(([^)]+)\\)/);
    if (!m) return null;
    const p = m[1].split(/[\\s,\\/]+/).filter(Boolean).map(Number);
    return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 };
  };
  const lum = (c) => {
    const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
    return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b);
  };
  const blend = (fg, bg) => ({
    r: fg.r * fg.a + bg.r * (1 - fg.a), g: fg.g * fg.a + bg.g * (1 - fg.a), b: fg.b * fg.a + bg.b * (1 - fg.a), a: 1,
  });
  // The first solid color behind; unknown (null) with an image/gradient
  const backgroundOf = (el) => {
    for (let n = el; n; n = n.parentElement) {
      const s = getComputedStyle(n);
      if (s.backgroundImage && s.backgroundImage !== "none") return null;
      const c = parse(s.backgroundColor);
      if (c && c.a >= 0.5) return c.a < 1 ? blend(c, { r: 255, g: 255, b: 255, a: 1 }) : c;
    }
    return { r: 255, g: 255, b: 255, a: 1 };
  };
  const hiddenByStyle = (el) => {
    for (let n = el; n; n = n.parentElement) {
      const s = getComputedStyle(n);
      if (s.visibility === "hidden" || s.display === "none" || Number(s.opacity) < 0.1) return true;
    }
    return false;
  };
  const pinned = (el) => {
    for (let n = el; n; n = n.parentElement) {
      const p = getComputedStyle(n).position;
      if (p === "fixed" || p === "sticky") return true;
    }
    return false;
  };
  const out = [];
  const seen = new Set();
  const all = document.body ? document.body.querySelectorAll("*") : [];
  let checked = 0;
  // Text covered by the sensitive field mask (field-mask.ts) isn't the site's problem
  const mask = window[Symbol.for("detectline.mask")];
  for (const el of all) {
    if (mask && mask.has(el)) continue;
    if (checked >= MAX_EL || out.length >= 20) break;
    if (/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|INPUT|TEXTAREA|SELECT|OPTION|SVG|IFRAME)$/i.test(el.tagName)) continue;
    let own = "";
    for (const c of el.childNodes) if (c.nodeType === 3) own += c.textContent;
    own = own.replace(/\\s+/g, " ").trim();
    if (own.length < 2 || !/[\\p{L}\\p{N}]/u.test(own)) continue;
    const r = el.getBoundingClientRect();
    if (r.width <= 2 || r.height <= 2) continue;
    checked++;
    if (hiddenByStyle(el)) continue;
    const s = getComputedStyle(el);
    const text = (el.innerText || own).replace(/\\s+/g, " ").trim();
    if (!text || seen.has(text)) continue;
    // -webkit-text-fill-color overrides the text color (its default equals color)
    const fg = parse(s.webkitTextFillColor) || parse(s.color);
    const bg = backgroundOf(el);
    // Gradient text (background-clip: text) can't be judged by color measurement
    const clipText = /text/.test(s.backgroundClip + " " + (s.webkitBackgroundClip || ""));
    if (fg && bg && !clipText) {
      const c = blend(fg, bg);
      const l1 = lum(c), l2 = lum(bg);
      const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      if (ratio < LOW) { seen.add(text); out.push({ text, reason: "contrast", ratio: Math.round(ratio * 10) / 10 }); continue; }
    }
    // Covered or not: can only be checked in the part visible on screen
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    if (x < 0 || y < 0 || x > innerWidth || y > innerHeight) continue;
    const top = document.elementFromPoint(x, y);
    if (!top || top === el || el.contains(top) || top.contains(el)) continue;
    if (pinned(top)) continue;
    seen.add(text);
    out.push({ text, reason: "covered" });
  }
  return out;
})()`;

/** Unreadable texts (at most MAX_REPORTED). Empty if it can't be measured. */
export async function findHiddenTexts(page: Page): Promise<HiddenText[]> {
  const found = (await page.evaluate(SCRIPT).catch(() => [])) as HiddenText[];
  // Nested elements can give the same text twice: the shorter is dropped if it's inside the longer
  const unique = found.filter(
    (h, i) =>
      !found.some((o, j) => j !== i && o.text.length > h.text.length && o.text.includes(h.text)),
  );
  return unique.slice(0, MAX_REPORTED).map((h) => ({
    ...h,
    text: h.text.length > MAX_TEXT_CHARS ? `${h.text.slice(0, MAX_TEXT_CHARS - 1)}…` : h.text,
  }));
}

/** The line added to the view; empty if there's no unreadable text. */
export function visibilityLine(hidden: HiddenText[]): string {
  if (hidden.length === 0) return "";
  const parts = hidden.map((h) =>
    h.reason === "contrast"
      ? `"${h.text}" (text color almost the same as its background, contrast ${h.ratio?.toFixed(1)}:1)`
      : `"${h.text}" (covered by another element)`,
  );
  return `Visibility: users can't read these texts: ${parts.join("; ")}\n`;
}

const MAX_BROKEN_IMAGES = 10;

/**
 * The site's own (same-origin) images that take space on screen, were attempted but stayed empty. Images
 * from other sites (ads, analytics pixels) don't count.
 */
export async function findBrokenImages(page: Page): Promise<string[]> {
  const found = (await page
    .evaluate(
      `[...document.images]
        .filter((img) => img.currentSrc || img.src)
        .filter((img) => img.complete && img.naturalWidth === 0)
        .filter((img) => { const r = img.getBoundingClientRect(); return r.width > 0 && r.height > 0; })
        .map((img) => img.currentSrc || img.src)
        .filter((src) => { try { return new URL(src).origin === location.origin; } catch { return false; } })
        .map((src) => new URL(src).pathname)`,
    )
    .catch(() => [])) as string[];
  return [...new Set(found)].slice(0, MAX_BROKEN_IMAGES);
}

/** The broken image line in the view (the worker's measurement, not the page's text). */
export const IMAGES_LINE_RE = /^Images: .*\n/m;

/** The line added to the view; empty if no image failed to load. */
export function brokenImagesLine(paths: string[]): string {
  return paths.length
    ? `Images: these images on the page failed to load: ${paths.join(", ")}\n`
    : "";
}
