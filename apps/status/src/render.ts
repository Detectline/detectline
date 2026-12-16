/**
 * The JSON the page reads (pure): from components' confirmed states, daily records and open
 * incidents. Same format as public/mock.js (the page reads both).
 */
import { COMPONENT_NAME, SERVICES, worst, type ComponentId, type State } from "./config";
import { lastDays, rollupDays, uptime, type Day, type DayRow } from "./daily";
import type { OutageKind } from "./history";
import type { Impact } from "./incidents";

/** Days the page keeps (two 90-day windows with the arrows). */
export const HISTORY_DAYS = 180;

export interface IncidentView {
  id: number;
  title: string;
  impact: Impact;
  startedAt: string;
  updates: { at: string; label: string; body: string }[];
}

export interface PageComponent {
  id: ComponentId;
  name: string;
  description: string;
  status: State;
  days: Day[];
  uptime: number | null;
}

export interface PageStatus {
  version: 1;
  generatedAt: string;
  overall: State;
  summary: string;
  incident: { title: string; status: State; updates: IncidentView["updates"] } | null;
  services: (Omit<PageComponent, "id"> & { id: string; components: PageComponent[] })[];
  /** Component outage history, newest first; endedAt null means ongoing. */
  history: HistoryItem[];
}

export interface HistoryItem {
  component: ComponentId;
  name: string;
  kind: OutageKind;
  startedAt: string;
  endedAt: string | null;
}

const IMPACT_TONE: Record<Impact, State> = {
  minor: "degraded",
  major: "outage",
  critical: "outage",
  maintenance: "maintenance",
};

const SUMMARY: Record<State, string> = {
  operational:
    "The website, dashboard, GitHub integration and test runs are working normally, with no active incidents or degraded performance.",
  degraded: "Some parts of Detectline are slower than usual. We're looking into it.",
  outage: "Some parts of Detectline aren't working. We're looking into it.",
  maintenance: "Some parts of Detectline are under scheduled maintenance.",
};

export function renderStatus(input: {
  now: Date;
  current: Partial<Record<ComponentId, State>>;
  rows: Partial<Record<ComponentId, DayRow[]>>;
  incidents: IncidentView[];
  history?: {
    component: ComponentId;
    kind: OutageKind;
    started_at: string;
    ended_at: string | null;
  }[];
}): PageStatus {
  const today = input.now.toISOString().slice(0, 10);
  const services = SERVICES.map((s) => {
    const components: PageComponent[] = s.components.map((c) => {
      const days = lastDays(input.rows[c.id] ?? [], today, HISTORY_DAYS);
      return {
        ...c,
        status: input.current[c.id] ?? "operational",
        days,
        uptime: uptime(days),
      };
    });
    const days = rollupDays(components.map((c) => c.days));
    return {
      id: s.id,
      name: s.name,
      description: s.description,
      status: components.map((c) => c.status).reduce(worst),
      days,
      uptime: uptime(days),
      components,
    };
  });

  // The incident shown: the most severe impact, newest start on ties
  const order: Impact[] = ["maintenance", "minor", "major", "critical"];
  const shown = [...input.incidents].sort(
    (a, b) =>
      order.indexOf(b.impact) - order.indexOf(a.impact) || b.startedAt.localeCompare(a.startedAt),
  )[0];

  let overall = services.map((s) => s.status).reduce(worst);
  if (shown) overall = worst(overall, IMPACT_TONE[shown.impact]);

  return {
    version: 1,
    generatedAt: input.now.toISOString(),
    overall,
    summary: SUMMARY[overall],
    incident: shown
      ? {
          title: shown.title,
          status: IMPACT_TONE[shown.impact],
          // Newest update first
          updates: [...shown.updates].sort((a, b) => b.at.localeCompare(a.at)),
        }
      : null,
    services,
    history: (input.history ?? [])
      .filter((h) => COMPONENT_NAME[h.component])
      .map((h) => ({
        component: h.component,
        name: COMPONENT_NAME[h.component],
        kind: h.kind,
        startedAt: h.started_at,
        endedAt: h.ended_at,
      })),
  };
}
