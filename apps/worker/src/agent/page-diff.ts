/**
 * Page diff mode: when staying on the same page, only the changed lines go to the model instead of the
 * whole page. Off by default (PAGE_DIFF_ENABLED); not turned on without measuring it with evals.
 *
 * The real gain comes from the cache: today old pages are removed every turn, so the start of the
 * conversation changes every turn and the page part can't use the prompt cache. In this mode the last
 * full page and the diffs after it stay fixed in the conversation; everything up to the end of the
 * previous turn is read from the cache (a tenth of the normal price), and only the small diff text is new.
 *
 * The full page goes when: it's the first view, the address / active tab / active iframe changed, one of
 * the views was truncated, the diff text is larger than PAGE_DIFF_MAX_RATIO of the page,
 * PAGE_DIFF_MAX_DIFFS diffs have piled up since the last full page, or the diff is too large to compute.
 *
 * The diff block explains itself ("everything else is unchanged"): the system prompt doesn't change and
 * the prompt version is the same in both modes; in the training trace the mode is told apart by the
 * turn's `pageDiff` field.
 */
import { pageBlockText } from "./conversation";

/** At most this many diff blocks after the last full page; then a full page again. */
export const PAGE_DIFF_MAX_DIFFS = 6;
/** If the diff text is larger than this share of the page, the full page is clearer. */
export const PAGE_DIFF_MAX_RATIO = 0.4;
/** Upper bound for the diff computation (product of line counts); a full page above it. */
const MAX_DIFF_CELLS = 400_000;

export const PAGE_CHANGES_HEADER =
  "Page changes since your last view (everything not listed is unchanged):";
export const PAGE_UNCHANGED_TEXT = "Page unchanged since your last view.";

const TRUNCATED_MARK = "\n...(truncated)";

/**
 * The run's mode: `enabled` (PAGE_DIFF_ENABLED) turns it on for all; otherwise on with probability
 * `share` (PAGE_DIFF_SHARE, 0–1). Canary: to turn it on for part of the runs in prod and compare the two
 * groups with real runs from the same period (page-diff-report).
 */
export function choosePageDiffMode(
  enabled: boolean,
  share: number,
  random: () => number = Math.random,
): boolean {
  if (enabled) return true;
  if (!(share > 0)) return false;
  return random() < Math.min(share, 1);
}

export type PageViewKind = "full" | "diff";
export interface PageViewDecision {
  kind: PageViewKind;
  /** The block text sent to the model. */
  text: string;
}

/**
 * The view's identity: address (without #), active iframe and active tab. If any changes the full page
 * goes; if the same, a diff.
 */
export function pageKey(view: string): string {
  const url = view.match(/^URL: (\S*)/m)?.[1]?.split("#")[0] ?? "";
  const frame = view.match(/^\[Active iframe \(([^)]*)\)/m)?.[1] ?? "";
  const tab = view.match(/^Tabs: .*\[(\d+), current\]/m)?.[1] ?? "";
  return `${url}|${frame}|${tab}`;
}

const indentOf = (line: string) => line.length - line.trimStart().length;

/** Operations from a line-based longest common subsequence: equal, deleted, added. */
type Op = { kind: "same" | "del" | "add"; line: string; prevIndex: number; nextIndex: number };

function diffOps(prev: string[], next: string[]): Op[] | null {
  const n = prev.length;
  const m = next.length;
  if (n * m > MAX_DIFF_CELLS) return null;
  // lcs[i][j]: the common subsequence length for prev[i..] and next[j..]
  const lcs: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i]![j] =
        prev[i] === next[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
    }
  }
  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && prev[i] === next[j]) {
      ops.push({ kind: "same", line: prev[i]!, prevIndex: i, nextIndex: j });
      i++;
      j++;
    } else if (i < n && (j >= m || lcs[i + 1]![j]! >= lcs[i]![j + 1]!)) {
      // On ties deleted first: reads in "old line → new line" order
      ops.push({ kind: "del", line: prev[i]!, prevIndex: i, nextIndex: j });
      i++;
    } else {
      ops.push({ kind: "add", line: next[j]!, prevIndex: i, nextIndex: j });
      j++;
    }
  }
  return ops;
}

/**
 * The line's ancestors (earlier lines with less indentation), outermost first. The accessibility tree is
 * indented: just saying "this line changed" doesn't say where the line is.
 */
function ancestorsOf(lines: string[], index: number): string[] {
  const out: string[] = [];
  let indent = index < lines.length ? indentOf(lines[index]!) : 0;
  for (let k = Math.min(index, lines.length) - 1; k >= 0 && indent > 0; k--) {
    const line = lines[k]!;
    if (!line.trim()) continue;
    const ind = indentOf(line);
    if (ind < indent) {
      out.unshift(line.trim().replace(/:$/, ""));
      indent = ind;
    }
  }
  return out;
}

/**
 * The diff text between two views (without a header). Empty text if nothing changed; null if the diff
 * is too large to compute.
 */
export function diffPageViews(prevView: string, nextView: string): string | null {
  const prev = prevView.split("\n");
  const next = nextView.split("\n");
  const ops = diffOps(prev, next);
  if (!ops) return null;

  const hunks: Op[][] = [];
  let current: Op[] = [];
  for (const op of ops) {
    if (op.kind === "same") {
      if (current.length) hunks.push(current);
      current = [];
    } else {
      current.push(op);
    }
  }
  if (current.length) hunks.push(current);

  const out: string[] = [];
  for (const hunk of hunks) {
    // If only empty lines changed there's nothing to tell the model
    if (!hunk.some((o) => o.line.trim())) continue;
    const firstAdd = hunk.find((o) => o.kind === "add");
    const ancestors = firstAdd
      ? ancestorsOf(next, firstAdd.nextIndex)
      : ancestorsOf(prev, hunk[0]!.prevIndex);
    // Indentation within a section is kept relative to the least indented line (so nested new elements read right)
    const indents = hunk.filter((o) => o.line.trim()).map((o) => indentOf(o.line));
    const minIndent = indents.length ? Math.min(...indents) : 0;
    if (ancestors.length) out.push(`In: ${ancestors.join(" > ")}`);
    for (const op of hunk) {
      if (!op.line.trim()) continue;
      const shown = op.line.slice(Math.min(minIndent, indentOf(op.line)));
      out.push(`${op.kind === "add" ? "  added:   " : "  removed: "}${shown}`);
    }
  }
  return out.join("\n");
}

/**
 * Tracks the page the model saw during the run and decides on each observation whether a full page or
 * a diff goes. Always the full page when off (the current behavior).
 */
export class PageViewTracker {
  private prev: string | null = null;
  private key = "";
  private diffsSinceFull = 0;

  constructor(private readonly enabled: boolean) {}

  next(view: string): PageViewDecision {
    if (this.enabled && this.canDiff(view)) {
      const body = diffPageViews(this.prev!, view);
      if (body !== null) {
        const text = body === "" ? PAGE_UNCHANGED_TEXT : `${PAGE_CHANGES_HEADER}\n${body}`;
        if (text.length <= PAGE_DIFF_MAX_RATIO * view.length) {
          this.prev = view;
          this.diffsSinceFull += 1;
          return { kind: "diff", text };
        }
      }
    }
    this.prev = view;
    this.key = pageKey(view);
    this.diffsSinceFull = 0;
    return { kind: "full", text: pageBlockText(view) };
  }

  private canDiff(view: string): boolean {
    return (
      this.prev !== null &&
      this.diffsSinceFull < PAGE_DIFF_MAX_DIFFS &&
      pageKey(view) === this.key &&
      !this.prev.includes(TRUNCATED_MARK) &&
      !view.includes(TRUNCATED_MARK)
    );
  }
}
