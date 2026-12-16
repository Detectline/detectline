/**
 * Ref targeting (ARIA_REFS_ENABLED): for controls that can't be found by role + name.
 *
 * Problem: tools find elements by role and name, and the first match wins. If a page has three
 * "Add to cart" buttons the second can never be reached; unlabeled icon buttons (trash can, heart) can't
 * be picked at all.
 *
 * Solution: the page view is produced from Playwright's AI-mode accessibility tree and brought close to
 * the current format (`generic` wrappers dropped, iframe contents not shown, refs removed). A ref stays
 * only on interactive controls that share the same role + name or have no name; a hint from the DOM is
 * added next to it (icon, title, name/id, the heading it sits in):
 * `- button "Add to cart" [ref=e12] hint="in:Blue mug"`.
 *
 * If the model gives a ref the worker turns it into role + name + index at the start of the step
 * (resolveRef); the deletion brake, step cache, reproduction and session tracking work with role + name
 * as before.
 *
 * Limits (Playwright): refs belong to the last AI view; every view taken in the default mode resets them.
 * So a ref is resolved right after the model's decision, before another view is taken.
 */
import type { Frame, Locator, Page } from "playwright";

type Target = Page | Frame;
type AriaRole = Parameters<Page["getByRole"]>[0];

/** Interactive roles that can take a ref. */
export const REF_ROLES = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "checkbox",
  "radio",
  "combobox",
  "listbox",
  "option",
  "spinbutton",
  "slider",
  "switch",
  "tab",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "treeitem",
]);

/** At most this many hints per view (each is a browser call). */
export const MAX_HINTS = 40;
const MAX_HINT_CHARS = 120;

// "- button "Add to cart" [ref=e6] [cursor=pointer]: metin"
const LINE_RE = /^(\s*)- (.*)$/;
const NODE_RE = /^([a-z]+)(?: "((?:[^"\\]|\\.)*)")?((?: \[[^\]]*\])*)(:.*)?$/;
const REF_ATTR_RE = /\[ref=([a-z0-9]+)\]/;
// Attributes not shown in the view: ref (added separately), focus and cursor
const DROPPED_ATTR_RE = / \[(?:ref=[^\]]*|active|cursor=[^\]]*)\]/g;

interface ParsedLine {
  indent: number;
  role?: string;
  name?: string;
  attrs: string;
  rest: string;
  ref?: string;
  raw: string;
}

function parseLine(line: string): ParsedLine | null {
  const m = LINE_RE.exec(line);
  if (!m) return null;
  const indent = m[1]!.length;
  const body = m[2]!;
  const node = NODE_RE.exec(body);
  if (!node) return { indent, attrs: "", rest: "", raw: body };
  const attrs = node[3] ?? "";
  return {
    indent,
    role: node[1],
    ...(node[2] !== undefined ? { name: node[2] } : {}),
    attrs: attrs.replace(DROPPED_ATTR_RE, ""),
    rest: node[4] ?? "",
    ...(REF_ATTR_RE.test(attrs) ? { ref: REF_ATTR_RE.exec(attrs)![1] } : {}),
    raw: body,
  };
}

const dupKey = (role: string, name: string) => `${role}\u0000${name}`;

/**
 * Brings the AI-mode view close to the current format; a ref stays only on interactive controls that
 * have no name or share the same role + name. `refs`: the refs left in the view, in order.
 */
export function compactAiSnapshot(ai: string): { text: string; refs: string[] } {
  const parsed = ai.split("\n").map((line) => ({ line, p: parseLine(line) }));

  // How many times the same role + name appears (iframe contents don't count: they're not in the view)
  const counts = new Map<string, number>();
  let skipBelow = -1;
  for (const { p } of parsed) {
    if (!p) continue;
    if (skipBelow >= 0 && p.indent > skipBelow) continue;
    skipBelow = p.role === "iframe" ? p.indent : -1;
    if (p.role && REF_ROLES.has(p.role) && p.name) {
      const key = dupKey(p.role, p.name);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }

  const out: string[] = [];
  const refs: string[] = [];
  // Indents of dropped wrappers: the lines under each shift one level left
  const dropped: number[] = [];
  skipBelow = -1;
  for (const { line, p } of parsed) {
    if (!p) {
      if (line.trim()) out.push(line);
      continue;
    }
    if (skipBelow >= 0 && p.indent > skipBelow) continue;
    skipBelow = -1;
    while (dropped.length && dropped[dropped.length - 1]! >= p.indent) dropped.pop();
    const pad = " ".repeat(Math.max(0, p.indent - 2 * dropped.length));
    if (!p.role) {
      out.push(`${pad}- ${p.raw}`);
      continue;
    }
    if (p.role === "generic" && p.name === undefined) {
      const inline = p.rest.replace(/^:\s*/, "");
      if (!inline) {
        dropped.push(p.indent);
        continue;
      }
      // A wrapper carrying text: a text line as in the default view
      out.push(`${pad}- text: ${inline}`);
      continue;
    }
    if (p.role === "iframe") {
      out.push(`${pad}- iframe${p.attrs}`);
      skipBelow = p.indent;
      continue;
    }
    const name = p.name !== undefined ? ` "${p.name}"` : "";
    const needsRef =
      p.ref !== undefined &&
      REF_ROLES.has(p.role) &&
      (!p.name || (counts.get(dupKey(p.role, p.name)) ?? 0) > 1);
    if (needsRef) refs.push(p.ref!);
    out.push(`${pad}- ${p.role}${name}${p.attrs}${needsRef ? ` [ref=${p.ref}]` : ""}${p.rest}`);
  }
  return { text: out.join("\n"), refs };
}

/**
 * The control's hint: its icon, title, name or id attribute and the heading it sits in
 * ("icon:lucide-trash; in:Blue mug"). Runs in the browser. Built from text because helpers added by
 * tsx don't exist in the browser (Playwright doesn't call a function given as text).
 */
const HINT_SCRIPT = new Function(
  "el",
  `
  const clean = (s) => String(s || "").replace(/\\s+/g, " ").replace(/"/g, "'").trim().slice(0, 40);
  const parts = [];
  let icon = "";
  const use = el.querySelector("use");
  const href = use && (use.getAttribute("href") || use.getAttribute("xlink:href"));
  if (href) icon = href.replace(/^.*#/, "");
  const svg = el.querySelector("svg");
  if (!icon && svg) icon = svg.getAttribute("data-icon") || svg.id || "";
  if (!icon) {
    const classes = [el, ...el.querySelectorAll("svg, i, span")]
      .map((n) => String(n.getAttribute("class") || ""))
      .join(" ");
    const m = classes.match(/\\b(?:lucide|fa|bi|mdi|icon|ti|ri|ph)-[a-z0-9-]+/i);
    if (m) icon = m[0];
  }
  const img = el.querySelector("img");
  if (!icon && img) {
    icon = (img.getAttribute("src") || "").split("/").pop().split("?")[0].replace(/\\.[a-z0-9]+$/i, "");
  }
  if (icon) parts.push("icon:" + clean(icon));
  if (el.getAttribute("title")) parts.push("title:" + clean(el.getAttribute("title")));
  if (el.getAttribute("name")) parts.push("name:" + clean(el.getAttribute("name")));
  else if (el.id) parts.push("id:" + clean(el.id));
  let node = el.parentElement;
  for (let i = 0; i < 6 && node && node !== document.body; i++, node = node.parentElement) {
    const h = node.querySelector("h1, h2, h3, h4, h5, h6, [role=heading], legend, caption, strong, b");
    if (h && !h.contains(el) && !el.contains(h)) {
      const t = clean(h.textContent);
      if (t) {
        parts.push("in:" + t);
        break;
      }
    }
  }
  return parts.join("; ");
`,
) as (el: Element) => string;

async function hintFor(locator: Locator): Promise<string> {
  const hint = await locator.evaluate(HINT_SCRIPT, undefined, { timeout: 1_000 }).catch(() => "");
  return typeof hint === "string" ? hint.slice(0, MAX_HINT_CHARS) : "";
}

/** The page's (or iframe's) view with refs: the AI view, simplified and with hints. */
export async function refView(target: Target): Promise<string> {
  const ai = await target.locator("body").ariaSnapshot({ mode: "ai" });
  const { text, refs } = compactAiSnapshot(ai);
  let view = text;
  for (const ref of refs.slice(0, MAX_HINTS)) {
    const hint = await hintFor(target.locator(`aria-ref=${ref}`));
    if (hint) view = view.replace(`[ref=${ref}]`, `[ref=${ref}] hint="${hint}"`);
  }
  return view;
}

/** Elements by role + name; with an empty name all elements of that role (the index counts within this). */
export function byRole(target: Target, role: string, name: string): Locator {
  return name ? target.getByRole(role as AriaRole, { name }) : target.getByRole(role as AriaRole);
}

export interface ResolvedRef {
  role: string;
  /** Accessible name; empty for an unlabeled control. */
  name: string;
  /** Its index (from 0) among the `byRole(role, name)` matches. */
  nth: number;
  /** The hint in the view; the deletion brake for unlabeled controls looks at it. */
  hint: string;
}

/**
 * Turns a ref in the view into role + name + index; null if the ref is no longer on the page. It takes
 * a view in the default mode, so that view's refs are invalid after the call.
 */
export async function resolveRef(target: Target, ref: string): Promise<ResolvedRef | null> {
  if (!/^(?:f\d+)?e\d+$/.test(ref)) return null;
  const locator = target.locator(`aria-ref=${ref}`);
  if ((await locator.count().catch(() => 0)) !== 1) return null;
  const handle = await locator.elementHandle({ timeout: 1_000 }).catch(() => null);
  if (!handle) return null;
  try {
    const hint = await hintFor(locator);
    const own = await locator.ariaSnapshot({ timeout: 1_000 }).catch(() => "");
    const first = parseLine(own.split("\n")[0] ?? "");
    if (!first?.role || !REF_ROLES.has(first.role)) return null;
    const name = (first.name ?? "").replace(/\\(.)/g, "$1");
    const nth = (await byRole(target, first.role, name)
      .evaluateAll((els, el) => els.indexOf(el), handle)
      .catch(() => -1)) as number;
    if (nth < 0) return null;
    return { role: first.role, name, nth, hint };
  } finally {
    await handle.dispose().catch(() => undefined);
  }
}
