/**
 * Visual comparison: the difference between a page's grid fingerprint (worker:
 * browser/page-fingerprint.ts) and the one from the last successful test. A cell counts as changed
 * when its brightness changes noticeably (threshold); the share of changed cells is returned. It
 * doesn't affect the result and is shown for information (before / after in the dashboard, a line in the PR comment).
 */
export const FINGERPRINT_COLS = 32;
export const FINGERPRINT_ROWS = 24;
/** Brightness difference (0–255) for a cell to count as changed. */
export const CELL_THRESHOLD = 24;
/** Above this share of changed cells the page counts as "visually changed". */
export const VISUAL_CHANGE_MIN = 0.1;

/** Share of changed cells (0–1); null if the fingerprints don't match. */
export function visualDiff(a: string, b: string): number | null {
  const x = Uint8Array.from(atob(a), (c) => c.charCodeAt(0));
  const y = Uint8Array.from(atob(b), (c) => c.charCodeAt(0));
  const n = FINGERPRINT_COLS * FINGERPRINT_ROWS;
  if (x.length !== n || y.length !== n) return null;
  let changed = 0;
  for (let i = 0; i < n; i++) if (Math.abs(x[i]! - y[i]!) > CELL_THRESHOLD) changed += 1;
  return changed / n;
}
