/**
 * Grounding learned facts in their source.
 *
 * When the agent says "this site has this rule" at the end of a test, it must quote the supporting text
 * from the page verbatim (finish → discovered_facts[].evidence). The worker looks for this quote in the
 * page views it showed the agent during the test:
 *   - if found, the fact is saved with the quote + page address + step number,
 *   - if not found, the fact is dropped (it may be made up or misremembered).
 * So every automatic fact in the project notes can answer "where was it seen".
 */

export interface SeenPage {
  /** The step count when the view was taken (seen after this step) */
  step: number;
  /** The page's path (without the origin), e.g. /cart?x=1 */
  path: string;
  /** Simplified text for comparison */
  norm: string;
}

export interface FactClaim {
  fact: string;
  evidence: string;
  kind?: "rule" | "fact";
}

export interface GroundedFact {
  kind: "rule" | "fact";
  text: string;
  quote: string;
  url: string;
  step: number;
}

const MAX_PAGES = 80;
const MAX_TEXT = 30_000;

/** Lowercase, single spaces, without quotes and ARIA markers. */
export function normalizeForMatch(text: string): string {
  return text
    .toLowerCase()
    .replace(/["“”'‘’`]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** An address's path without the origin; as is if it can't be parsed. */
export function pathOf(url: string): string {
  try {
    const u = new URL(url);
    return `${u.pathname}${u.search}`.slice(0, 200);
  } catch {
    return url.slice(0, 200);
  }
}

export class PageLog {
  private readonly pages: SeenPage[] = [];

  record(step: number, url: string, snapshot: string): void {
    const norm = normalizeForMatch(snapshot.replace(/^- /gm, "")).slice(0, MAX_TEXT);
    const path = pathOf(url);
    const last = this.pages[this.pages.length - 1];
    if (last && last.path === path && last.norm === norm) return;
    this.pages.push({ step, path, norm });
    if (this.pages.length > MAX_PAGES) this.pages.shift();
  }

  /**
   * Looks for each fact's quote in the pages seen. The quote must be at least 4 and at most 300
   * characters. Found facts come back with the page they were first seen on; the rest are counted and dropped.
   */
  ground(claims: FactClaim[]): { grounded: GroundedFact[]; dropped: number } {
    const grounded: GroundedFact[] = [];
    let dropped = 0;
    for (const c of claims) {
      const quote = c.evidence.replace(/\s+/g, " ").trim().slice(0, 300);
      // The model sometimes joins several lines with " / " or "...": each part must be found on the same
      // page. Parts shorter than 4 characters (e.g. "$") don't count.
      const parts = quote
        .split(/\s+\/\s+|\s*\|\s*|\s*(?:\.\.\.|…)\s*|\n/)
        .map(normalizeForMatch)
        .filter((p) => p.length >= 4);
      const page = parts.length
        ? this.pages.find((p) => parts.every((part) => p.norm.includes(part)))
        : undefined;
      if (!page || !c.fact.trim()) {
        dropped += 1;
        if (process.env.DEBUG_GROUNDING)
          console.log(`[grounding] dropped: ${c.fact} <- "${quote}"`);
        continue;
      }
      grounded.push({
        kind: c.kind ?? "fact",
        text: c.fact.trim(),
        quote,
        url: page.path,
        step: page.step,
      });
    }
    return { grounded, dropped };
  }
}
