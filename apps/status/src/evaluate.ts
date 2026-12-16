/**
 * Component states from measurements (pure; used by tick.ts).
 *
 * The raw state is each turn's measurement. For the state shown on the page ("confirmed") an
 * outage must be seen in two turns in a row: a single failed probe (a network hiccup, a restart
 * during a deploy) isn't an outage. Recovery and degradation show right away.
 */
import { COMPONENT_IDS, worst, type ComponentId, type State } from "./config";

/** An HTTP probe: did it respond (2xx/3xx) and how long it took. */
export interface Probe {
  ok: boolean;
  ms: number;
}

/** Components in the api's /status response (except website: that's measured from outside). */
export type ApiComponents = Record<Exclude<ComponentId, "website">, State>;

/** A third-party status page (Atlassian Statuspage): null if unknown. */
export type ThirdParty = "operational" | "degraded" | "outage" | null;

export interface Measurements {
  website: Probe;
  signIn: Probe;
  /** null if the api was unreachable or the response malformed. */
  api: ApiComponents | null;
  anthropic: ThirdParty;
  github: ThirdParty;
}

/** A page responding this slowly is "degraded". */
export const SLOW_MS = 5_000;

const probeState = (p: Probe): State =>
  !p.ok ? "outage" : p.ms > SLOW_MS ? "degraded" : "operational";

/** A component in maintenance stays in maintenance; the others get the third party's state added. */
function withThirdParty(own: State, third: ThirdParty): State {
  if (own === "maintenance" || third === null) return own;
  return worst(own, third);
}

/** This turn's raw states. If the api is unreachable, everything it reports counts as an outage. */
export function rawStates(m: Measurements): Record<ComponentId, State> {
  const website = probeState(m.website);
  if (!m.api) {
    return Object.fromEntries(
      COMPONENT_IDS.map((c) => [c, c === "website" ? website : "outage"]),
    ) as Record<ComponentId, State>;
  }
  const signIn = probeState(m.signIn);
  return {
    website,
    dashboard: signIn === "outage" ? "outage" : worst(m.api.dashboard, signIn),
    events: withThirdParty(m.api.events, m.github),
    checks: withThirdParty(m.api.checks, m.github),
    queue: m.api.queue,
    browsers: m.api.browsers,
    ai: withThirdParty(m.api.ai, m.anthropic),
  };
}

/**
 * The state shown on the page: an outage is confirmed if the previous turn was a raw outage too;
 * otherwise the previous confirmed state stays. On the first turn (no previous) the raw state is accepted.
 */
export function confirm(
  raw: State,
  prevRaw: State | undefined,
  prevConfirmed: State | undefined,
): State {
  if (raw !== "outage") return raw;
  if (prevRaw === undefined) return raw;
  if (prevRaw === "outage") return "outage";
  return prevConfirmed ?? "operational";
}

/** Atlassian Statuspage indicator (status.json: status.indicator). Their maintenance doesn't affect us. */
export function statuspageState(indicator: unknown): ThirdParty {
  switch (indicator) {
    case "none":
    case "maintenance":
      return "operational";
    case "minor":
      return "degraded";
    case "major":
    case "critical":
      return "outage";
    default:
      return null;
  }
}

const STATES: State[] = ["operational", "degraded", "outage", "maintenance"];

/** Validates the api's /status response: null if the format is unexpected (as if unreachable). */
export function parseApiStatus(json: unknown): ApiComponents | null {
  const c = (json as { version?: unknown; components?: Record<string, unknown> })?.components;
  if ((json as { version?: unknown })?.version !== 1 || !c || typeof c !== "object") return null;
  const out: Partial<ApiComponents> = {};
  for (const id of COMPONENT_IDS) {
    if (id === "website") continue;
    const v = c[id];
    if (!STATES.includes(v as State)) return null;
    out[id] = v as State;
  }
  return out as ApiComponents;
}
