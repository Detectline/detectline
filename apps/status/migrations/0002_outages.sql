-- Component outage history: the "Incidents" list at the bottom of the page (src/history.ts).
-- Each row is a component's outage or degraded period; ended_at NULL means ongoing.
CREATE TABLE outages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  component TEXT NOT NULL,
  kind TEXT NOT NULL,
  started_at TEXT NOT NULL,
  ended_at TEXT
);
CREATE INDEX outages_open ON outages (ended_at);
CREATE INDEX outages_started ON outages (started_at);
