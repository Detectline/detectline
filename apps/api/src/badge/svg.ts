/**
 * The README badge's SVG (similar to shields.io's "flat" style). A pure function: no database, so
 * the unit test runs without opening queue/redis.
 */
export type BadgeState = "passing" | "failing" | "incomplete" | "error" | "no tests" | "not found";

const COLOR: Record<BadgeState, string> = {
  passing: "#2b8a3e",
  failing: "#c92a2a",
  incomplete: "#8a6d1f",
  error: "#8a6d1f",
  "no tests": "#6b7280",
  "not found": "#6b7280",
};

const LABEL = "detectline";

/** Approximate width for 11px Verdana (close to shields' average). */
function textWidth(s: string): number {
  let w = 0;
  for (const ch of s) w += /[mw]/.test(ch) ? 10 : /[ilt]/.test(ch) ? 4.5 : ch === " " ? 4 : 7.2;
  return Math.round(w);
}

export function badgeSvg(state: BadgeState): string {
  const lw = textWidth(LABEL) + 12;
  const vw = textWidth(state) + 12;
  const w = lw + vw;
  const color = COLOR[state];
  const aria = `${LABEL}: ${state}`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="20" role="img" aria-label="${aria}"><title>${aria}</title><linearGradient id="s" x2="0" y2="100%"><stop offset="0" stop-color="#bbb" stop-opacity=".1"/><stop offset="1" stop-opacity=".1"/></linearGradient><clipPath id="r"><rect width="${w}" height="20" rx="3" fill="#fff"/></clipPath><g clip-path="url(#r)"><rect width="${lw}" height="20" fill="#3d4451"/><rect x="${lw}" width="${vw}" height="20" fill="${color}"/><rect width="${w}" height="20" fill="url(#s)"/></g><g fill="#fff" text-anchor="middle" font-family="Verdana,Geneva,DejaVu Sans,sans-serif" font-size="11"><text x="${lw / 2}" y="14">${LABEL}</text><text x="${lw + vw / 2}" y="14">${state}</text></g></svg>`;
}

/** Badge status from the run's status. */
export function badgeStateOf(status: string | null | undefined): BadgeState {
  if (status === "passed") return "passing";
  if (status === "failed") return "failing";
  if (status === "incomplete") return "incomplete";
  if (status === "error") return "error";
  return "no tests";
}
