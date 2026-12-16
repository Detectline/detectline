/**
 * Pure calculations for impact estimation (no database; separate so it can be unit tested).
 *
 * Without reading code we answer "which pages does this PR affect" from two sources:
 *   1. History: which pages tests of PRs that touched the same file (or folder) before visited, and
 *      on which of them problems were found (file_page_links).
 *   2. Names: do the words in the file path match the page path and title
 *      (src/cart/applyCoupon.ts ↔ /cart "Your cart").
 */

// Path segments that carry no meaning
const STOP = new Set([
  "src",
  "app",
  "apps",
  "lib",
  "libs",
  "components",
  "component",
  "index",
  "page",
  "pages",
  "ts",
  "tsx",
  "js",
  "jsx",
  "mjs",
  "css",
  "scss",
  "test",
  "tests",
  "spec",
  "utils",
  "util",
  "hooks",
  "hook",
  "api",
  "server",
  "client",
  "shared",
  "common",
  "ui",
  "web",
  "packages",
  "routes",
  "route",
  "layout",
  "view",
  "views",
  "the",
  "and",
  "for",
  "new",
  "get",
  "set",
]);

/** Meaningful words in a path or text: split on camelCase and separators, lowercased. */
export function tokens(text: string): string[] {
  return text
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9ğüşıöç]+/)
    .filter((t) => t.length >= 3 && !STOP.has(t) && !/^\d+$/.test(t))
    .map((t) => (t.endsWith("s") && t.length > 4 ? t.slice(0, -1) : t)); // carts -> cart
}

/** History keys for a file: the file itself and its folder. */
export function linkKeys(path: string): { key: string; weight: number }[] {
  const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
  return [{ key: path, weight: 2 }, ...(dir ? [{ key: `${dir}/`, weight: 1 }] : [])];
}

export interface PageCandidate {
  path: string;
  title: string;
}

export interface HistoryLink {
  fileKey: string;
  page: string;
  visits: number;
  bugs: number;
}

export interface Impact {
  page: string;
  score: number;
  reasons: string[];
}

/**
 * Scores pages by the changed files. Past links: (visits + 3×problems) × key weight; name match:
 * 2 points per shared word. Returns the top `limit` pages.
 */
export function scoreImpact(
  files: string[],
  pages: PageCandidate[],
  links: HistoryLink[],
  limit = 5,
): Impact[] {
  const scores = new Map<string, Impact>();
  const add = (page: string, score: number, reason: string) => {
    const cur = scores.get(page) ?? { page, score: 0, reasons: [] };
    cur.score += score;
    if (!cur.reasons.includes(reason) && cur.reasons.length < 3) cur.reasons.push(reason);
    scores.set(page, cur);
  };

  for (const f of files) {
    for (const { key, weight } of linkKeys(f)) {
      for (const l of links.filter((x) => x.fileKey === key)) {
        const s = (l.visits + 3 * l.bugs) * weight;
        if (s > 0) {
          add(l.page, s, l.bugs ? `bugs found here after changes to ${key}` : `tested with ${key}`);
        }
      }
    }
    const ft = new Set(tokens(f));
    for (const p of pages) {
      const common = [...new Set(tokens(`${p.path} ${p.title}`))].filter((t) => ft.has(t));
      if (common.length) add(p.path, 2 * common.length, `name: ${common.join(", ")}`);
    }
  }
  return [...scores.values()].sort((a, b) => b.score - a.score).slice(0, limit);
}

export interface Suspect {
  file: string;
  score: number;
  /** Short reason for the report: "name" name match, "history" led to a problem on this page before */
  why: ("name" | "history")[];
}

/**
 * Scores suspects among the PR's changed files for a new problem's page (at most `limit`).
 * Name: 2 points per word shared between the file path and the page's path, title or the failing
 * check's text (e.g. "Coupon total" ↔ applyCoupon.ts). History: 3 × problems × key weight if tests
 * that touched this file or folder before found problems on this page.
 * Visits alone (no problem) give no points: a page being tested doesn't make a file a suspect.
 * `links` must not include this run's own contribution (see impact.ts suspectsOfRun).
 * Empty list if no file matches: the report still says "new" but shows no files.
 */
export function suspectFiles(
  files: string[],
  bug: { page: string; title?: string; target: string },
  links: HistoryLink[],
  limit = 3,
): Suspect[] {
  const pageTokens = new Set(tokens(`${bug.page} ${bug.title ?? ""} ${bug.target}`));
  const out: Suspect[] = [];
  for (const file of files) {
    let score = 0;
    const why: Suspect["why"] = [];
    const common = [...new Set(tokens(file))].filter((t) => pageTokens.has(t));
    if (common.length) {
      score += 2 * common.length;
      why.push("name");
    }
    for (const { key, weight } of linkKeys(file)) {
      for (const l of links) {
        if (l.fileKey === key && l.page === bug.page && l.bugs > 0) {
          score += 3 * l.bugs * weight;
          if (!why.includes("history")) why.push("history");
        }
      }
    }
    if (score > 0) out.push({ file, score, why });
  }
  return out.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file)).slice(0, limit);
}
