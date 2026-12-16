/**
 * The status Worker's pure logic: states from measurements, consecutive failures, daily summary,
 * automatic incidents, alert decisions and the page JSON.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { planAlerts, type AlertKey } from "./alerts";
import { COMPONENT_IDS, type ComponentId, type State } from "./config";
import { addMinute, lastDays, rollupDays, uptime } from "./daily";
import {
  confirm,
  parseApiStatus,
  rawStates,
  statuspageState,
  type ApiComponents,
  type Measurements,
} from "./evaluate";
import { planHistory } from "./history";
import { planAutoIncidents } from "./incidents";
import { renderStatus } from "./render";

const API_OK: ApiComponents = {
  dashboard: "operational",
  events: "operational",
  checks: "operational",
  queue: "operational",
  browsers: "operational",
  ai: "operational",
};
const fine: Measurements = {
  website: { ok: true, ms: 200 },
  signIn: { ok: true, ms: 300 },
  api: API_OK,
  anthropic: "operational",
  github: "operational",
};
const all = (s: State) =>
  Object.fromEntries(COMPONENT_IDS.map((c) => [c, s])) as Record<ComponentId, State>;

describe("rawStates", () => {
  it("all good", () => {
    assert.deepEqual(rawStates(fine), all("operational"));
  });

  it("if the api is unreachable everything except the site is an outage", () => {
    const r = rawStates({ ...fine, api: null });
    assert.equal(r.website, "operational");
    assert.ok(COMPONENT_IDS.filter((c) => c !== "website").every((c) => r[c] === "outage"));
  });

  it("slow page is degraded, a page that doesn't load is an outage; the sign-in page affects the dashboard", () => {
    assert.equal(rawStates({ ...fine, website: { ok: true, ms: 6_000 } }).website, "degraded");
    assert.equal(rawStates({ ...fine, website: { ok: false, ms: 10_000 } }).website, "outage");
    assert.equal(rawStates({ ...fine, signIn: { ok: false, ms: 10_000 } }).dashboard, "outage");
    assert.equal(rawStates({ ...fine, signIn: { ok: true, ms: 7_000 } }).dashboard, "degraded");
  });

  it("Anthropic's and GitHub's status are added to the related components; a component in maintenance stays in maintenance", () => {
    const r = rawStates({ ...fine, anthropic: "outage", github: "degraded" });
    assert.equal(r.ai, "outage");
    assert.equal(r.events, "degraded");
    assert.equal(r.checks, "degraded");
    assert.equal(r.queue, "operational");
    const off = rawStates({
      ...fine,
      api: { ...API_OK, ai: "maintenance" },
      anthropic: "outage",
    });
    assert.equal(off.ai, "maintenance");
  });
});

describe("confirm", () => {
  it("an outage is only confirmed when seen in two turns in a row; recovery shows right away", () => {
    assert.equal(confirm("outage", "operational", "operational"), "operational");
    assert.equal(confirm("outage", "outage", "operational"), "outage");
    assert.equal(confirm("operational", "outage", "outage"), "operational");
    assert.equal(confirm("degraded", "operational", "operational"), "degraded");
    assert.equal(confirm("outage", undefined, undefined), "outage", "first turn");
    // A one-turn outage keeps the previous confirmed state (degraded if degradation continues)
    assert.equal(confirm("outage", "degraded", "degraded"), "degraded");
  });
});

describe("third parties and the api response", () => {
  it("Statuspage indicator", () => {
    assert.equal(statuspageState("none"), "operational");
    assert.equal(statuspageState("maintenance"), "operational");
    assert.equal(statuspageState("minor"), "degraded");
    assert.equal(statuspageState("major"), "outage");
    assert.equal(statuspageState("critical"), "outage");
    assert.equal(statuspageState(undefined), null);
  });

  it("the api /status response is validated; null if malformed", () => {
    assert.deepEqual(parseApiStatus({ version: 1, components: API_OK }), API_OK);
    assert.equal(parseApiStatus({ version: 2, components: API_OK }), null);
    assert.equal(parseApiStatus({ version: 1, components: { ...API_OK, ai: "broken" } }), null);
    assert.equal(parseApiStatus("<html>"), null);
    assert.equal(parseApiStatus(null), null);
  });
});

describe("daily summary", () => {
  it("minutes add up by state, the day's state is the worst", () => {
    let d = addMinute(undefined, "2026-11-23", "operational");
    d = addMinute(d, "2026-11-23", "degraded");
    d = addMinute(d, "2026-11-23", "outage");
    d = addMinute(d, "2026-11-23", "operational");
    assert.deepEqual(d, { date: "2026-11-23", status: "outage", down: 1, slow: 1, maint: 0 });
  });

  it("days without a record are none; a service's day is the worst of its components; uptime", () => {
    const a = lastDays(
      [{ date: "2026-11-23", status: "outage", down: 144, slow: 0, maint: 0 }],
      "2026-11-23",
      3,
    );
    assert.deepEqual(
      a.map((x) => x.status),
      ["none", "none", "outage"],
    );
    const b = lastDays(
      [{ date: "2026-11-23", status: "degraded", down: 0, slow: 60, maint: 0 }],
      "2026-11-23",
      3,
    );
    const s = rollupDays([a, b]);
    assert.deepEqual(s[2], { date: "2026-11-23", status: "outage", down: 144, slow: 60, maint: 0 });
    // 144 min outage / 1440 = 10%
    assert.equal(uptime(a), 90);
    assert.equal(uptime(lastDays([], "2026-11-23", 3)), null);
  });
});

describe("automatic incidents", () => {
  const states = { ...all("operational"), queue: "outage", browsers: "outage" } as Record<
    ComponentId,
    State
  >;

  it("outages shorter than 3 min don't open one; components going down in the same turn share one", () => {
    assert.equal(planAutoIncidents(states, { queue: 2, browsers: 2 }, []).open, null);
    const p = planAutoIncidents(states, { queue: 3, browsers: 5 }, []);
    assert.deepEqual(p.open?.components, ["queue", "browsers"]);
    assert.equal(p.open?.title, "Queue and Browser workers are down");
    assert.equal(p.open?.impact, "major");
  });

  it("no new incident for a component an open automatic one covers; it closes on recovery", () => {
    const open = [
      { id: 7, source: "auto" as const, components: ["queue", "browsers"] as ComponentId[] },
    ];
    assert.equal(planAutoIncidents(states, { queue: 9, browsers: 9 }, open).open, null);
    const fixed = planAutoIncidents(all("operational"), {}, open);
    assert.deepEqual(fixed.resolve, [
      { id: 7, body: "Queue and Browser workers are working normally again." },
    ]);
  });

  it("manual incidents are left alone; more than four components get one title", () => {
    const manual = [{ id: 3, source: "manual" as const, components: ["queue"] as ComponentId[] }];
    assert.deepEqual(planAutoIncidents(all("operational"), {}, manual).resolve, []);
    const many = planAutoIncidents(
      all("outage"),
      Object.fromEntries(COMPONENT_IDS.map((c) => [c, 5])),
      [],
    );
    assert.equal(many.open?.title, "Several Detectline services are down");
  });
});

describe("alerts", () => {
  const base = {
    siteUrl: "https://detectline.ai",
    statusApiUrl: "https://detectline.ai/api/status",
    now: "2026-11-23T10:00:00.000Z",
  };

  it("api unreachable for two turns sends down once, resolved once on recovery", () => {
    const none = new Set<AlertKey>();
    assert.deepEqual(
      planAlerts({ ...base, apiFailStreak: 1, websiteDown: false, active: none }).mails,
      [],
    );
    const down = planAlerts({ ...base, apiFailStreak: 2, websiteDown: false, active: none });
    assert.deepEqual(
      down.mails.map((m) => [m.key, m.kind]),
      [["api", "down"]],
    );
    assert.deepEqual(
      planAlerts({ ...base, apiFailStreak: 5, websiteDown: false, active: down.active }).mails,
      [],
      "not sent again",
    );
    const back = planAlerts({ ...base, apiFailStreak: 0, websiteDown: false, active: down.active });
    assert.deepEqual(
      back.mails.map((m) => [m.key, m.kind]),
      [["api", "resolved"]],
    );
    assert.equal(back.active.size, 0);
  });

  it("a site crash is a separate alert", () => {
    const r = planAlerts({ ...base, apiFailStreak: 0, websiteDown: true, active: new Set() });
    assert.deepEqual(
      r.mails.map((m) => [m.key, m.kind]),
      [["website", "down"]],
    );
  });
});

describe("renderStatus", () => {
  const now = new Date("2026-11-23T12:00:00.000Z");

  it("all good: no incident, summary text, services with their components", () => {
    const p = renderStatus({ now, current: all("operational"), rows: {}, incidents: [] });
    assert.equal(p.overall, "operational");
    assert.equal(p.incident, null);
    assert.match(p.summary, /working normally/);
    assert.deepEqual(
      p.services.map((s) => [s.id, s.components.length]),
      [
        ["web", 2],
        ["github", 2],
        ["runs", 3],
      ],
    );
    assert.equal(p.services[0]!.days.length, 180);
    assert.equal(p.services[0]!.uptime, null, "no records at all");
  });

  it("a service's state is the worst of its components; the most severe incident is shown, updates newest first", () => {
    const p = renderStatus({
      now,
      current: { ...all("operational"), browsers: "outage" },
      rows: { browsers: [{ date: "2026-11-23", status: "outage", down: 30, slow: 0, maint: 0 }] },
      incidents: [
        {
          id: 1,
          title: "Planned upgrade",
          impact: "maintenance",
          startedAt: "2026-11-23T11:00:00.000Z",
          updates: [{ at: "2026-11-23T11:00:00.000Z", label: "In progress", body: "…" }],
        },
        {
          id: 2,
          title: "Browser workers are down",
          impact: "major",
          startedAt: "2026-11-23T11:50:00.000Z",
          updates: [
            { at: "2026-11-23T11:50:00.000Z", label: "Investigating", body: "a" },
            { at: "2026-11-23T11:55:00.000Z", label: "Identified", body: "b" },
          ],
        },
      ],
    });
    assert.equal(p.overall, "outage");
    assert.equal(p.services.find((s) => s.id === "runs")!.status, "outage");
    assert.equal(p.incident?.title, "Browser workers are down");
    assert.deepEqual(
      p.incident?.updates.map((u) => u.label),
      ["Identified", "Investigating"],
    );
  });

  it("a maintenance incident while components are fine sets the overall state to maintenance", () => {
    const p = renderStatus({
      now,
      current: all("operational"),
      rows: {},
      incidents: [
        {
          id: 1,
          title: "Maintenance",
          impact: "maintenance",
          startedAt: now.toISOString(),
          updates: [],
        },
      ],
    });
    assert.equal(p.overall, "maintenance");
    assert.equal(p.incident?.status, "maintenance");
  });
});

describe("outage history", () => {
  const at = "2026-11-24T10:00:00.000Z";

  it("outage and degradation open records; maintenance and normal don't", () => {
    const states = {
      ...all("operational"),
      website: "outage",
      ai: "degraded",
      queue: "maintenance",
    } as Record<ComponentId, State>;
    const plan = planHistory(states, [], at, { website: "2026-11-24T09:58:00.000Z" });
    assert.deepEqual(plan.close, []);
    assert.deepEqual(plan.open, [
      { component: "website", kind: "outage", startedAt: "2026-11-24T09:58:00.000Z" },
      { component: "ai", kind: "degraded", startedAt: at },
    ]);
  });

  it("an ongoing record doesn't reopen; it closes on recovery; degraded to outage makes two records", () => {
    const open = [
      { id: 1, component: "website" as const, kind: "outage" as const },
      { id: 2, component: "ai" as const, kind: "degraded" as const },
      { id: 3, component: "queue" as const, kind: "outage" as const },
    ];
    const states = { ...all("operational"), website: "outage", ai: "outage" } as Record<
      ComponentId,
      State
    >;
    const plan = planHistory(states, open, at);
    assert.deepEqual(plan.close.sort(), [2, 3]);
    assert.deepEqual(plan.open, [{ component: "ai", kind: "outage", startedAt: at }]);
  });

  it("in the page JSON with the component name, order preserved", () => {
    const page = renderStatus({
      now: new Date(at),
      current: {},
      rows: {},
      incidents: [],
      history: [
        { component: "dashboard", kind: "outage", started_at: at, ended_at: null },
        {
          component: "ai",
          kind: "degraded",
          started_at: "2026-11-23T10:00:00.000Z",
          ended_at: "2026-11-23T10:07:00.000Z",
        },
      ],
    });
    assert.deepEqual(page.history, [
      { component: "dashboard", name: "Dashboard", kind: "outage", startedAt: at, endedAt: null },
      {
        component: "ai",
        name: "AI model",
        kind: "degraded",
        startedAt: "2026-11-23T10:00:00.000Z",
        endedAt: "2026-11-23T10:07:00.000Z",
      },
    ]);
  });
});
