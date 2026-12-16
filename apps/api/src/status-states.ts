/**
 * Component status for the status page: a pure calculation from the monitor's findings (used by
 * routes/status.ts). No dependencies: tested without a database or env.
 *
 * - If the monitor didn't run (database or Redis unreachable): everything outage
 * - dashboard: degraded if api 500 errors are rising
 * - events, checks: outage if the GitHub App is off, degraded if api 500 errors are rising
 * - queue, browsers, ai: maintenance if runs are off (RUNS_ENABLED=false);
 *   queue: a run waiting over 15 min is degraded, 60 min and above outage;
 *   browsers: no worker heartbeat is outage; ai: runs ending with internal errors in the last 15 min are degraded
 */
import type { AlertKind } from "./monitor";

export const STATUS_COMPONENTS = [
  "dashboard",
  "events",
  "checks",
  "queue",
  "browsers",
  "ai",
] as const;
export type StatusComponent = (typeof STATUS_COMPONENTS)[number];
export type ComponentState = "operational" | "degraded" | "outage" | "maintenance";

/** An outage if the queue waits longer than this many minutes (slowness over 15 min). */
export const QUEUE_OUTAGE_MINUTES = 60;
export interface StatusInput {
  /** Whether the monitor ran (the database and Redis responded). */
  reachable: boolean;
  problems: AlertKind[];
  oldestQueuedMinutes: number | null;
  runsEnabled: boolean;
  githubEnabled: boolean;
}

export function componentStates(i: StatusInput): Record<StatusComponent, ComponentState> {
  if (!i.reachable) {
    return Object.fromEntries(STATUS_COMPONENTS.map((c) => [c, "outage"])) as Record<
      StatusComponent,
      ComponentState
    >;
  }
  const has = (k: AlertKind) => i.problems.includes(k);
  const apiErrors: ComponentState = has("api_errors") ? "degraded" : "operational";
  const github: ComponentState = i.githubEnabled ? apiErrors : "outage";
  const runs = (state: ComponentState): ComponentState => (i.runsEnabled ? state : "maintenance");
  return {
    dashboard: apiErrors,
    events: github,
    checks: github,
    queue: runs(
      (i.oldestQueuedMinutes ?? 0) >= QUEUE_OUTAGE_MINUTES
        ? "outage"
        : has("queue_stalled")
          ? "degraded"
          : "operational",
    ),
    browsers: runs(has("worker_down") ? "outage" : "operational"),
    ai: runs(has("run_errors") ? "degraded" : "operational"),
  };
}
