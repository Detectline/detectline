/**
 * Component outage history (pure): on each turn, which record closes and which opens from the
 * confirmed states. Outages and degradation are recorded; maintenance isn't (it's announced by
 * hand). If there's no open record but the component is still bad (e.g. the table was added
 * later), a record opens from when the outage started: the list corrects itself.
 */
import { COMPONENT_IDS, type ComponentId, type State } from "./config";

export type OutageKind = "outage" | "degraded";

export interface OpenOutage {
  id: number;
  component: ComponentId;
  kind: OutageKind;
}

export interface HistoryPlan {
  close: number[];
  open: { component: ComponentId; kind: OutageKind; startedAt: string }[];
}

/** Records shown on the page and how long they're kept. */
export const HISTORY_SHOWN = 15;
export const HISTORY_RETENTION_DAYS = 90;

const kindOf = (s: State): OutageKind | null => (s === "outage" || s === "degraded" ? s : null);

export function planHistory(
  states: Record<ComponentId, State>,
  open: OpenOutage[],
  at: string,
  outageSince: Partial<Record<ComponentId, string>> = {},
): HistoryPlan {
  const plan: HistoryPlan = { close: [], open: [] };
  for (const c of COMPONENT_IDS) {
    const want = kindOf(states[c]);
    const rows = open.filter((o) => o.component === c);
    const keep = rows.find((o) => o.kind === want);
    for (const o of rows) if (o !== keep) plan.close.push(o.id);
    if (want && !keep) {
      plan.open.push({
        component: c,
        kind: want,
        startedAt: (want === "outage" && outageSince[c]) || at,
      });
    }
  }
  return plan;
}
