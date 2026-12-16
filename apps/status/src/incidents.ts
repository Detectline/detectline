/**
 * Automatic incidents (pure): decides what to open and close; tick.ts does the work.
 *
 * - Opens one if a component has been in (confirmed) outage for AUTO_OPEN_MINUTES and no open
 *   automatic incident covers it. Components going down in the same turn share one incident (so
 *   an api crash doesn't open six).
 * - An automatic incident closes when none of its components is in outage.
 * - Incidents opened by hand are left alone; the team closes them.
 *
 * Texts are in English (shown on the page).
 */
import { COMPONENT_IDS, COMPONENT_NAME, type ComponentId, type State } from "./config";

export const AUTO_OPEN_MINUTES = 3;

export type Impact = "minor" | "major" | "critical" | "maintenance";

export interface OpenIncident {
  id: number;
  source: "auto" | "manual";
  components: ComponentId[];
}

export interface IncidentPlan {
  open: { title: string; impact: Impact; components: ComponentId[]; body: string } | null;
  resolve: { id: number; body: string }[];
}

function names(ids: ComponentId[]): string {
  const n = ids.map((id) => COMPONENT_NAME[id]);
  return n.length <= 1 ? (n[0] ?? "") : `${n.slice(0, -1).join(", ")} and ${n.at(-1)}`;
}

const verb = (ids: ComponentId[]) => (ids.length === 1 ? "is" : "are");

export function planAutoIncidents(
  states: Record<ComponentId, State>,
  outageMinutes: Partial<Record<ComponentId, number>>,
  open: OpenIncident[],
): IncidentPlan {
  const auto = open.filter((i) => i.source === "auto");
  const covered = new Set(auto.flatMap((i) => i.components));
  const failing = COMPONENT_IDS.filter(
    (c) =>
      states[c] === "outage" && (outageMinutes[c] ?? 0) >= AUTO_OPEN_MINUTES && !covered.has(c),
  );
  const title =
    failing.length === 0
      ? ""
      : failing.length <= 3
        ? `${names(failing)} ${verb(failing)} down`
        : "Several Detectline services are down";
  return {
    open: failing.length
      ? {
          title,
          impact: "major",
          components: failing,
          body: `${names(failing)} ${verb(failing)} not working. We're looking into it and will post updates here.`,
        }
      : null,
    resolve: auto
      .filter((i) => i.components.every((c) => states[c] !== "outage"))
      .map((i) => ({
        id: i.id,
        body: `${names(i.components)} ${verb(i.components)} working normally again.`,
      })),
  };
}
