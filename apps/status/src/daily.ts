/**
 * Daily summary (pure): every turn adds a minute to the component's record for the day. Days are UTC.
 * A day can have both outage and degraded time; they're kept separately.
 */
import { worst, type DayState, type State } from "./config";

export interface DayRow {
  date: string;
  /** The worst state of the day. */
  status: State;
  /** Outage, degraded and maintenance minutes. */
  down: number;
  slow: number;
  maint: number;
}

/** Adds a turn's (a minute's) state to the day's record. */
export function addMinute(
  day: DayRow | undefined,
  date: string,
  state: State,
  minutes = 1,
): DayRow {
  const d = day ?? { date, status: "operational" as State, down: 0, slow: 0, maint: 0 };
  return {
    date,
    status: worst(d.status, state),
    down: d.down + (state === "outage" ? minutes : 0),
    slow: d.slow + (state === "degraded" ? minutes : 0),
    maint: d.maint + (state === "maintenance" ? minutes : 0),
  };
}

export interface Day {
  date: string;
  status: DayState;
  down: number;
  slow: number;
  maint: number;
}

/** The last `count` days (oldest first); days without a record are "none" (not monitored). */
export function lastDays(rows: DayRow[], today: string, count: number): Day[] {
  const byDate = new Map(rows.map((r) => [r.date, r]));
  const end = Date.parse(`${today}T00:00:00Z`);
  const out: Day[] = [];
  for (let i = count - 1; i >= 0; i--) {
    const date = new Date(end - i * 86_400_000).toISOString().slice(0, 10);
    const r = byDate.get(date);
    out.push(r ? { ...r } : { date, status: "none", down: 0, slow: 0, maint: 0 });
  }
  return out;
}

/** A service's days: the worst of its components each day, the highest minutes. */
export function rollupDays(lists: Day[][]): Day[] {
  return lists[0]!.map((d, i) => {
    const all = lists.map((l) => l[i]!);
    return {
      date: d.date,
      status: all.map((x) => x.status).reduce(worst),
      down: Math.max(...all.map((x) => x.down)),
      slow: Math.max(...all.map((x) => x.slow)),
      maint: Math.max(...all.map((x) => x.maint)),
    };
  });
}

/**
 * Uptime (%): outage minutes count fully, degraded half; maintenance doesn't count.
 * null when no day has data. Rounding down happens on the page.
 */
export function uptime(days: Day[]): number | null {
  const known = days.filter((d) => d.status !== "none");
  if (!known.length) return null;
  const lost = known.reduce((m, d) => m + d.down + d.slow / 2, 0);
  return Math.max(0, 100 - (lost / (known.length * 1440)) * 100);
}
