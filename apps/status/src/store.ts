/** D1 access (status Worker). Schema: migrations/0001_init.sql. */
import type { ComponentId, State } from "./config";
import type { DayRow } from "./daily";
import type { HistoryPlan, OpenOutage, OutageKind } from "./history";
import type { Impact, OpenIncident } from "./incidents";
import type { IncidentView } from "./render";

export async function getMeta(db: D1Database): Promise<Map<string, string>> {
  const { results } = await db
    .prepare("SELECT key, value FROM meta")
    .all<{ key: string; value: string }>();
  return new Map(results.map((r) => [r.key, r.value]));
}

export function setMetaStatements(
  db: D1Database,
  entries: [string, string | null][],
): D1PreparedStatement[] {
  return entries.map(([k, v]) =>
    v === null
      ? db.prepare("DELETE FROM meta WHERE key = ?").bind(k)
      : db
          .prepare(
            "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
          )
          .bind(k, v),
  );
}

export function sampleStatements(
  db: D1Database,
  at: string,
  rows: { component: ComponentId; raw: State; state: State }[],
): D1PreparedStatement[] {
  return rows.map((r) =>
    db
      .prepare("INSERT INTO samples (at, component, raw, state) VALUES (?, ?, ?, ?)")
      .bind(at, r.component, r.raw, r.state),
  );
}

export function pruneSamplesStatement(db: D1Database, before: string): D1PreparedStatement {
  return db.prepare("DELETE FROM samples WHERE at < ?").bind(before);
}

export async function getDays(db: D1Database, since: string): Promise<Map<ComponentId, DayRow[]>> {
  const { results } = await db
    .prepare(
      "SELECT component, date, status, down, slow, maint FROM daily WHERE date >= ? ORDER BY date",
    )
    .bind(since)
    .all<DayRow & { component: ComponentId }>();
  const out = new Map<ComponentId, DayRow[]>();
  for (const r of results) {
    const { component, ...row } = r;
    out.set(component, [...(out.get(component) ?? []), row]);
  }
  return out;
}

export function upsertDayStatement(
  db: D1Database,
  component: ComponentId,
  d: DayRow,
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO daily (component, date, status, down, slow, maint) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (component, date) DO UPDATE SET
         status = excluded.status, down = excluded.down, slow = excluded.slow, maint = excluded.maint`,
    )
    .bind(component, d.date, d.status, d.down, d.slow, d.maint);
}

interface IncidentRow {
  id: number;
  title: string;
  impact: Impact;
  source: "auto" | "manual";
  components: string;
  started_at: string;
}

/** Open incidents with their updates. */
export async function openIncidents(db: D1Database): Promise<(OpenIncident & IncidentView)[]> {
  const { results } = await db
    .prepare(
      "SELECT id, title, impact, source, components, started_at FROM incidents WHERE resolved_at IS NULL ORDER BY started_at",
    )
    .all<IncidentRow>();
  if (!results.length) return [];
  const ids = results.map((r) => r.id);
  const { results: updates } = await db
    .prepare(
      `SELECT incident_id, at, label, body FROM incident_updates WHERE incident_id IN (${ids.map(() => "?").join(",")}) ORDER BY at`,
    )
    .bind(...ids)
    .all<{ incident_id: number; at: string; label: string; body: string }>();
  return results.map((r) => ({
    id: r.id,
    title: r.title,
    impact: r.impact,
    source: r.source,
    components: JSON.parse(r.components) as ComponentId[],
    startedAt: r.started_at,
    updates: updates
      .filter((u) => u.incident_id === r.id)
      .map(({ at, label, body }) => ({ at, label, body })),
  }));
}

export async function createIncident(
  db: D1Database,
  i: {
    title: string;
    impact: Impact;
    source: "auto" | "manual";
    components: ComponentId[];
    at: string;
    label: string;
    body: string;
  },
): Promise<number> {
  const row = await db
    .prepare(
      "INSERT INTO incidents (title, impact, source, components, started_at) VALUES (?, ?, ?, ?, ?) RETURNING id",
    )
    .bind(i.title, i.impact, i.source, JSON.stringify(i.components), i.at)
    .first<{ id: number }>();
  const id = row!.id;
  await addUpdate(db, id, i.at, i.label, i.body);
  return id;
}

export async function addUpdate(
  db: D1Database,
  id: number,
  at: string,
  label: string,
  body: string,
): Promise<void> {
  await db
    .prepare("INSERT INTO incident_updates (incident_id, at, label, body) VALUES (?, ?, ?, ?)")
    .bind(id, at, label, body)
    .run();
}

export async function resolveIncident(
  db: D1Database,
  id: number,
  at: string,
  body: string,
): Promise<void> {
  await db.batch([
    db
      .prepare("UPDATE incidents SET resolved_at = ? WHERE id = ? AND resolved_at IS NULL")
      .bind(at, id),
    db
      .prepare(
        "INSERT INTO incident_updates (incident_id, at, label, body) VALUES (?, ?, 'Resolved', ?)",
      )
      .bind(id, at, body),
  ]);
}

export function saveCurrentStatement(
  db: D1Database,
  json: string,
  at: string,
): D1PreparedStatement {
  return db
    .prepare(
      "INSERT INTO current (id, json, at) VALUES (1, ?, ?) ON CONFLICT (id) DO UPDATE SET json = excluded.json, at = excluded.at",
    )
    .bind(json, at);
}

export async function getCurrent(db: D1Database): Promise<string | null> {
  const row = await db.prepare("SELECT json FROM current WHERE id = 1").first<{ json: string }>();
  return row?.json ?? null;
}

/** Ongoing component outages (history.ts). */
export async function openOutages(db: D1Database): Promise<OpenOutage[]> {
  const { results } = await db
    .prepare("SELECT id, component, kind FROM outages WHERE ended_at IS NULL")
    .all<OpenOutage>();
  return results;
}

export function historyStatements(
  db: D1Database,
  plan: HistoryPlan,
  at: string,
): D1PreparedStatement[] {
  return [
    ...plan.close.map((id) =>
      db.prepare("UPDATE outages SET ended_at = ? WHERE id = ? AND ended_at IS NULL").bind(at, id),
    ),
    ...plan.open.map((o) =>
      db
        .prepare("INSERT INTO outages (component, kind, started_at) VALUES (?, ?, ?)")
        .bind(o.component, o.kind, o.startedAt),
    ),
  ];
}

/** Finished, old records are deleted; an ongoing record stays however old. */
export function pruneOutagesStatement(db: D1Database, before: string): D1PreparedStatement {
  return db.prepare("DELETE FROM outages WHERE ended_at IS NOT NULL AND ended_at < ?").bind(before);
}

/** The list on the page: newest start first. */
export async function recentOutages(
  db: D1Database,
  limit: number,
): Promise<
  { component: ComponentId; kind: OutageKind; started_at: string; ended_at: string | null }[]
> {
  const { results } = await db
    .prepare(
      "SELECT component, kind, started_at, ended_at FROM outages ORDER BY started_at DESC, id DESC LIMIT ?",
    )
    .bind(limit)
    .all<{
      component: ComponentId;
      kind: OutageKind;
      started_at: string;
      ended_at: string | null;
    }>();
  return results;
}
