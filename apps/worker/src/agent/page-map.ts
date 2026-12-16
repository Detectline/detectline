/**
 * The app map: a summary of the pages the agent saw during the test.
 *
 * From each page view (ARIA tree) the page's path, title, main headings, buttons, form fields and links
 * are extracted. The same page (path pattern) seen more than once is merged. Page content (texts, amounts)
 * isn't kept; only "what's on this page". The result goes to the api, is added to the repository's map and
 * is given to the agent in later tests.
 */
import type { MappedPage } from "@detectline/shared";

const CAP = { headings: 5, buttons: 12, fields: 12, links: 12 };
const MAX_PAGES = 30;

/**
 * Turns the path into a pattern: the query and # are dropped, parts containing numbers/uuids/long ids
 * become ":id". /orders/1234?x=1 -> /orders/:id
 */
export function pathPattern(url: string): string {
  let pathname: string;
  try {
    pathname = new URL(url).pathname;
  } catch {
    pathname = url.split(/[?#]/)[0] ?? url;
  }
  const parts = pathname
    .split("/")
    .map((seg) =>
      /^\d+$/.test(seg) ||
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(seg) ||
      /^[0-9a-z]{16,}$/i.test(seg)
        ? ":id"
        : seg,
    );
  return (parts.join("/") || "/").slice(0, 200);
}

const LINE_RE =
  /^\s*-\s+(heading|button|textbox|searchbox|combobox|checkbox|radio|link)\s+"([^"]{1,80})"(.*)$/;

const pushCapped = (list: string[], value: string, cap: number) => {
  const v = value.replace(/\s+/g, " ").trim();
  if (v && list.length < cap && !list.includes(v)) list.push(v);
};

export class PageMap {
  private readonly pages = new Map<string, MappedPage>();

  /** Adds a page view to the map. view: snapshot() output (with URL:/Title: headers). */
  add(view: string): void {
    const url = view.match(/^URL: (\S+)/m)?.[1];
    if (!url || !/^https?:/i.test(url)) return;
    const path = pathPattern(url);
    let page = this.pages.get(path);
    if (!page) {
      if (this.pages.size >= MAX_PAGES) return;
      page = { path, title: "", headings: [], buttons: [], fields: [], links: [] };
      this.pages.set(path, page);
    }
    const title = view.match(/^Title: (.*)$/m)?.[1]?.trim();
    if (title && !page.title) page.title = title.slice(0, 120);

    for (const line of view.split("\n")) {
      const m = line.match(LINE_RE);
      if (!m) continue;
      const [, role, name, rest] = m as unknown as [string, string, string, string];
      if (role === "heading") {
        if (/\[level=[12]\]/.test(rest)) pushCapped(page.headings, name, CAP.headings);
      } else if (role === "button") pushCapped(page.buttons, name, CAP.buttons);
      else if (role === "link") pushCapped(page.links, name, CAP.links);
      else pushCapped(page.fields, name, CAP.fields);
    }
  }

  /** The pages seen, by displayed title. Texts go through the masker. */
  list(clean: (text: string) => string = (t) => t): MappedPage[] {
    const c = (xs: string[]) => xs.map(clean).filter(Boolean);
    return [...this.pages.values()].map((p) => ({
      path: clean(p.path),
      title: clean(p.title),
      headings: c(p.headings),
      buttons: c(p.buttons),
      fields: c(p.fields),
      links: c(p.links),
    }));
  }
}

/**
 * The short map text given to the agent (most-seen pages first, at most ~1500 characters). No page
 * content; where you can go and what's there.
 */
export function describeMap(pages: MappedPage[], maxChars = 1500): string {
  const lines: string[] = [];
  let used = 0;
  for (const p of pages) {
    const bits = [
      p.title || p.headings[0] || "",
      p.fields.length ? `fields: ${p.fields.slice(0, 6).join(", ")}` : "",
      p.buttons.length ? `buttons: ${p.buttons.slice(0, 6).join(", ")}` : "",
    ].filter(Boolean);
    const line = `- ${p.path}${bits.length ? ` — ${bits.join("; ")}` : ""}`;
    if (used + line.length > maxChars) break;
    lines.push(line);
    used += line.length + 1;
  }
  return lines.join("\n");
}
