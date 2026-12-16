-- Status page: D1 schema (wrangler d1 migrations apply)

-- Per-minute measurements: raw and confirmed state (kept 2 days)
CREATE TABLE samples (
  at TEXT NOT NULL,
  component TEXT NOT NULL,
  raw TEXT NOT NULL,
  state TEXT NOT NULL
);
CREATE INDEX samples_at ON samples (at);

-- Component × day (UTC): worst state and minutes
CREATE TABLE daily (
  component TEXT NOT NULL,
  date TEXT NOT NULL,
  status TEXT NOT NULL,
  down INTEGER NOT NULL DEFAULT 0,
  slow INTEGER NOT NULL DEFAULT 0,
  maint INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (component, date)
);

-- Incidents: automatic (from measurements) or manual (admin API)
CREATE TABLE incidents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  impact TEXT NOT NULL,
  source TEXT NOT NULL,
  components TEXT NOT NULL,
  started_at TEXT NOT NULL,
  resolved_at TEXT
);
CREATE INDEX incidents_open ON incidents (resolved_at);

CREATE TABLE incident_updates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  incident_id INTEGER NOT NULL REFERENCES incidents (id),
  at TEXT NOT NULL,
  label TEXT NOT NULL,
  body TEXT NOT NULL
);
CREATE INDEX incident_updates_incident ON incident_updates (incident_id);

-- Small state between turns: previous raw/confirmed state, outage start, alerts
CREATE TABLE meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- The last computed page JSON (GET /api/status returns it)
CREATE TABLE current (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  json TEXT NOT NULL,
  at TEXT NOT NULL
);
