/**
 * Visual problems measured in the browser during the run: the page overflowing the screen horizontally on
 * mobile (the "Layout:" line, browser/session.ts) and unreadable text (the "Visibility:" line,
 * browser/visibility.ts). The model sees these in the view every turn but can still say passed=true in real
 * runs; they're reminded once at finish (finish-guard.ts) and written to the training trace structured.
 * Kept once per page + problem.
 */
import type { VisualFinding } from "@detectline/shared";
import type { HiddenText } from "../browser/visibility";

const MAX_RUN_FINDINGS = 10;
const OVERFLOW_RE = /^Layout: the page is (\d+)px wide but the screen is (\d+)px/m;

const pathOf = (url: string): string => {
  try {
    return new URL(url).pathname;
  } catch {
    return url.split(/[?#]/)[0] ?? url;
  }
};

export class VisualFindings {
  private readonly findings = new Map<string, VisualFinding>();

  private add(key: string, finding: VisualFinding): void {
    if (this.findings.has(key) || this.findings.size >= MAX_RUN_FINDINGS) return;
    this.findings.set(key, {
      ...finding,
      path: finding.path.slice(0, 500),
      message: finding.message.slice(0, 500),
    });
  }

  /** Extracts a finding from the "Layout:" line in the view (mobile overflow). */
  recordOverflow(url: string, view: string): void {
    const m = OVERFLOW_RE.exec(view);
    if (!m) return;
    const path = pathOf(url);
    const contentWidth = Number(m[1]);
    const screenWidth = Number(m[2]);
    this.add(`overflow:${path}`, {
      kind: "layout_overflow",
      path,
      message: `On ${path} the page is ${contentWidth}px wide but the screen is ${screenWidth}px, so users must scroll sideways`,
      contentWidth,
      screenWidth,
    });
  }

  /** Extracts a finding from the "Visibility:" line's measurement; `clean` masks text from the site. */
  recordHidden(url: string, hidden: HiddenText[], clean: (text: string) => string): void {
    const path = pathOf(url);
    for (const h of hidden) {
      const text = clean(h.text).slice(0, 200);
      const quoted = JSON.stringify(text);
      this.add(`${h.reason}:${path}:${text}`, {
        kind: h.reason === "contrast" ? "low_contrast" : "covered_text",
        path,
        message:
          h.reason === "contrast"
            ? `On ${path} users can't read the text ${quoted}: its color is almost the same as its background (contrast ${h.ratio?.toFixed(1)}:1)`
            : `On ${path} the text ${quoted} is covered by another element`,
        text,
        ...(h.ratio !== undefined ? { contrast: h.ratio } : {}),
      });
    }
  }

  /** Extracts a finding from the "Images:" line's measurement (once per image path). */
  recordBrokenImages(url: string, paths: string[]): void {
    const path = pathOf(url);
    for (const img of paths) {
      this.add(`image:${img}`, {
        kind: "broken_image",
        path,
        message: `On ${path} the image ${img} failed to load`,
        text: img.slice(0, 200),
      });
    }
  }

  all(): VisualFinding[] {
    return [...this.findings.values()];
  }
}
