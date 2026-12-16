/**
 * Estimates the cost impact of page diff mode without the API: how would the real page sequence in the
 * training traces (the full view at every decision) have gone to the model in each mode?
 *
 * Only the page part is counted, in characters (token ≈ characters / 4). Price multipliers are Anthropic
 * prompt cache rates: normal input 1, cache write 1.25, cache read 0.1.
 * - Off (today): old pages are removed every turn, so every decision sends the full page at normal price.
 * - On: when the full page goes it's written to the cache; later decisions read that page and earlier
 *   diffs from the cache and write the new diff text.
 *
 * The estimate is conservative: in on mode past tool calls are read from the cache too, which isn't
 * counted. Quality (whether the model merges diffs correctly) can't be measured with this; that needs an eval.
 */
import type { RunTrainingTrace } from "@detectline/shared";
import { pageBlockText } from "../agent/conversation";
import { PAGE_UNCHANGED_TEXT, PageViewTracker } from "../agent/page-diff";

export const PRICE_INPUT = 1;
export const PRICE_CACHE_WRITE = 1.25;
export const PRICE_CACHE_READ = 0.1;

export interface PageDiffEstimate {
  runs: number;
  decisions: number;
  fullViews: number;
  diffViews: number;
  unchangedViews: number;
  /** Today's cost (characters × price multiplier). */
  offCost: number;
  /** Estimated cost in diff mode. */
  onCost: number;
}

/** The run's page sequence sent to the model: the full views of the turns where the model decided. */
function viewsOf(trace: RunTrainingTrace): string[] {
  return trace.turns.filter((t) => t.kind !== "step_cache").map((t) => t.pageSnapshot);
}

export function estimatePageDiff(traces: RunTrainingTrace[]): PageDiffEstimate {
  const out: PageDiffEstimate = {
    runs: 0,
    decisions: 0,
    fullViews: 0,
    diffViews: 0,
    unchangedViews: 0,
    offCost: 0,
    onCost: 0,
  };
  for (const trace of traces) {
    const views = viewsOf(trace);
    if (views.length === 0) continue;
    out.runs += 1;
    const tracker = new PageViewTracker(true);
    // The page part sitting in the cache: the last full page and the diffs after it
    let cached = 0;
    for (const view of views) {
      out.decisions += 1;
      out.offCost += pageBlockText(view).length * PRICE_INPUT;
      const decision = tracker.next(view);
      if (decision.kind === "full") {
        out.fullViews += 1;
        out.onCost += decision.text.length * PRICE_CACHE_WRITE;
        cached = decision.text.length;
      } else {
        if (decision.text === PAGE_UNCHANGED_TEXT) out.unchangedViews += 1;
        else out.diffViews += 1;
        out.onCost += cached * PRICE_CACHE_READ + decision.text.length * PRICE_CACHE_WRITE;
        cached += decision.text.length;
      }
    }
  }
  return out;
}
