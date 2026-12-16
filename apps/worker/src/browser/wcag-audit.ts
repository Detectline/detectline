/**
 * Accessibility audit (axe-core, MPL-2.0, used unmodified): WCAG 2.x A / AA rules run once on every tested
 * page, and only violations with "serious" or "critical" impact are kept.
 *
 * - Report only: not shown to the model and doesn't change the run's result; goes to RunResult.wcag and the
 *   training trace (signal). Once per page, at most MAX_PAGES pages per run.
 * - The axe script is injected into the page over CDP (the site's CSP can't block it), and `window.axe` is
 *   deleted after it runs. Only runs on the preview's own address and in the main frame.
 * - Doesn't delay the step: started after the view is taken (start), it runs in the page while the model
 *   thinks; it's awaited before the next work touching the page (tool, new view, end of run) (settle). So it
 *   doesn't race navigation and the result stays deterministic.
 * - Fail-open: a timeout or error doesn't affect the run, that page is skipped.
 * - Selectors and rule descriptions come from the site / axe: masked (loop) and shortened.
 *
 * AXE_AUDIT_ENABLED=false turns it off.
 */
import axe from "axe-core";
import type { Page } from "playwright";
import type { WcagFinding } from "@detectline/shared";

/** At most this many pages are audited per run. */
export const MAX_PAGES = 6;
/** At most this many findings per run (rule + page). */
export const MAX_FINDINGS = 30;
const RUN_TIMEOUT_MS = 8_000;
const MAX_TARGETS = 3;

// WCAG 2.0 / 2.1 / 2.2 A ve AA
const WCAG_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22a", "wcag22aa"];
const KEPT_IMPACTS = new Set(["serious", "critical"]);

interface AxeViolation {
  id: string;
  impact: string | null;
  help: string;
  helpUrl: string;
  tags: string[];
  nodes: Array<{ target: unknown[] }>;
}

const RUN_SCRIPT = `(async () => {
  const result = await window.axe.run(document, {
    runOnly: { type: "tag", values: ${JSON.stringify(WCAG_TAGS)} },
    resultTypes: ["violations"],
  });
  try { delete window.axe; } catch (e) { window.axe = undefined; }
  return result.violations.map((v) => ({
    id: v.id,
    impact: v.impact,
    help: v.help,
    helpUrl: v.helpUrl,
    tags: v.tags,
    nodes: v.nodes.map((n) => ({ target: n.target })),
  }));
})()`;

const originOf = (url: string): string | null => {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
};

/** Converts axe violations to report findings: only serious / critical, WCAG tags. */
export function toFindings(path: string, violations: AxeViolation[]): WcagFinding[] {
  return violations
    .filter((v) => v.impact !== null && KEPT_IMPACTS.has(v.impact) && v.nodes.length > 0)
    .map((v) => ({
      rule: v.id.slice(0, 80),
      impact: v.impact as WcagFinding["impact"],
      help: v.help.slice(0, 300),
      ...(v.helpUrl ? { helpUrl: v.helpUrl.slice(0, 300) } : {}),
      wcag: v.tags.filter((t) => /^wcag\d/.test(t)).slice(0, 6),
      path: path.slice(0, 300),
      count: v.nodes.length,
      targets: v.nodes
        .slice(0, MAX_TARGETS)
        .map((n) => n.target.map(String).join(" > ").slice(0, 200)),
    }))
    .sort((a, b) => (a.impact === b.impact ? b.count - a.count : a.impact === "critical" ? -1 : 1));
}

/** The run's WCAG audit; the observation (observation.ts) calls it after every view. */
export class WcagAuditor {
  private readonly audited = new Set<string>();
  private readonly found: WcagFinding[] = [];
  private pending: Promise<void> | null = null;

  constructor(private readonly baseUrl: string) {}

  /** Starts the audit in the background (returns without waiting); settle() waits for the previous one. */
  start(page: Page): void {
    const previous = this.pending;
    this.pending = (async () => {
      if (previous) await previous;
      await this.audit(page);
    })();
  }

  /** Waits for a running audit to finish (at most the timeout). Never throws. */
  async settle(): Promise<void> {
    const pending = this.pending;
    this.pending = null;
    if (pending) await pending;
  }

  /** Audits this page (path) if it wasn't audited before. Never throws. */
  async audit(page: Page): Promise<void> {
    if (page.isClosed() || this.audited.size >= MAX_PAGES) return;
    let path: string;
    try {
      const url = new URL(page.url());
      if (url.origin !== originOf(this.baseUrl)) return;
      path = url.pathname;
    } catch {
      return;
    }
    if (this.audited.has(path)) return;
    this.audited.add(path);
    try {
      const violations = await Promise.race([
        (async () => {
          await page.mainFrame().evaluate(axe.source);
          return (await page.mainFrame().evaluate(RUN_SCRIPT)) as AxeViolation[];
        })(),
        new Promise<null>((r) => setTimeout(() => r(null), RUN_TIMEOUT_MS)),
      ]);
      if (!violations) return;
      for (const f of toFindings(path, violations)) {
        if (this.found.length >= MAX_FINDINGS) break;
        this.found.push(f);
      }
    } catch {
      // measuring doesn't affect the run
    }
  }

  /** Findings in the run (unmasked; the loop masks them). */
  all(): WcagFinding[] {
    return [...this.found];
  }

  /** Number of pages audited. */
  get pages(): number {
    return this.audited.size;
  }
}
