// Fake data for design work: ?scenario=operational | degraded | outage | maintenance
// Same format as the JSON the status API returns.

const DAY = 24 * 60 * 60 * 1000;
/** Monitoring started this many days ago: before that is "no data" (grey). */
const MONITORED_DAYS = 46;
/** History: two windows (2 × 90 days) so the date range can go back. */
const HISTORY_DAYS = 180;

const SERVICES = [
  {
    id: "web",
    name: "Web application",
    description: "The website, sign-in and the dashboard.",
    components: [
      { id: "website", name: "Website", description: "detectline.ai and the documentation." },
      { id: "dashboard", name: "Dashboard", description: "Signing in, test results and settings." },
    ],
  },
  {
    id: "github",
    name: "GitHub integration",
    description: "Pull request events, checks and comments on GitHub.",
    components: [
      {
        id: "events",
        name: "Pull request events",
        description: "Receiving pull requests and approvals from GitHub.",
      },
      {
        id: "checks",
        name: "Checks & comments",
        description: "Posting test results back to your pull requests.",
      },
    ],
  },
  {
    id: "runs",
    name: "Test runs",
    description: "Approved tests start within minutes and run in a real browser.",
    components: [
      { id: "queue", name: "Queue", description: "Approved tests waiting to start." },
      { id: "browsers", name: "Browser workers", description: "Real browsers that run the tests." },
      { id: "ai", name: "AI model", description: "Anthropic's API, which drives the browser." },
    ],
  },
];

/** A day record: outage, degraded and maintenance minutes kept apart, as in the API (src/daily.ts). */
function day(date, status, minutes) {
  return {
    date,
    status,
    down: status === "outage" ? minutes : 0,
    slow: status === "degraded" ? minutes : 0,
    maint: status === "maintenance" ? minutes : 0,
  };
}

/** Day history: "none" before monitoring started, then mostly fine. */
function history(now, bad = {}) {
  const days = [];
  for (let i = HISTORY_DAYS - 1; i >= 0; i--) {
    const date = new Date(now - i * DAY).toISOString().slice(0, 10);
    if (i >= MONITORED_DAYS) days.push(day(date, "none", 0));
    else if (bad[i]) days.push(day(date, bad[i][0], bad[i][1]));
    else days.push(day(date, "operational", 0));
  }
  return days;
}

/** A service's day from its components' days: the worst. */
const ORDER = ["none", "operational", "maintenance", "degraded", "outage"];
const worst = (a, b) => (ORDER.indexOf(a) >= ORDER.indexOf(b) ? a : b);

function rollup(lists) {
  return lists[0].map((d, i) => {
    const all = lists.map((l) => l[i]);
    return {
      date: d.date,
      status: all.map((x) => x.status).reduce(worst),
      down: Math.max(...all.map((x) => x.down)),
      slow: Math.max(...all.map((x) => x.slow)),
      maint: Math.max(...all.map((x) => x.maint)),
    };
  });
}

/** Uptime (%): outage minutes count fully, degraded half; null without data. */
function uptime(days) {
  const known = days.filter((d) => d.status !== "none");
  if (!known.length) return null;
  const lost = known.reduce((m, d) => m + d.down + d.slow / 2, 0);
  return Math.max(0, 100 - (lost / (known.length * 24 * 60)) * 100);
}

const SUMMARY = {
  operational:
    "The website, dashboard, GitHub integration and test runs are working normally, with no active incidents or degraded performance.",
};

function build(name, now) {
  const comp = {
    website: history(now, { 30: ["degraded", 12] }),
    dashboard: history(now, { 30: ["outage", 18] }),
    events: history(now),
    checks: history(now, { 12: ["degraded", 25] }),
    queue: history(now, { 6: ["degraded", 60] }),
    browsers: history(now),
    ai: history(now, { 19: ["outage", 55] }),
  };
  const current = Object.fromEntries(Object.keys(comp).map((k) => [k, "operational"]));
  let incident = null;

  const today = (id, status, minutes) => {
    current[id] = status;
    comp[id][comp[id].length - 1] = day(comp[id].at(-1).date, status, minutes);
  };

  if (name === "degraded") {
    today("queue", "degraded", 20);
    incident = {
      title: "Tests are taking longer to start",
      status: "degraded",
      updates: [
        {
          at: new Date(now - 10 * 60 * 1000).toISOString(),
          label: "Identified",
          body: "A slow preview provider is holding up the queue. We've added capacity; new tests should start within 10 minutes.",
        },
        {
          at: new Date(now - 25 * 60 * 1000).toISOString(),
          label: "Investigating",
          body: "Some tests are waiting longer than usual to start. Tests that already started are not affected.",
        },
      ],
    };
  }
  if (name === "outage") {
    today("ai", "outage", 40);
    today("browsers", "outage", 40);
    incident = {
      title: "Tests can't run: Anthropic API outage",
      status: "outage",
      updates: [
        {
          at: new Date(now - 15 * 60 * 1000).toISOString(),
          label: "Monitoring",
          body: "Anthropic reports a partial recovery. We're retrying waiting tests; you won't be charged for tests that fail because of this.",
        },
        {
          at: new Date(now - 40 * 60 * 1000).toISOString(),
          label: "Identified",
          body: "Anthropic's API is down, so new tests can't run. Your pull requests show the test as pending; nothing is lost.",
        },
      ],
    };
  }
  if (name === "maintenance") {
    today("dashboard", "maintenance", 0);
    incident = {
      title: "Scheduled maintenance: database upgrade",
      status: "maintenance",
      updates: [
        {
          at: new Date(now - 5 * 60 * 1000).toISOString(),
          label: "In progress",
          body: "The dashboard is read-only until about 30 minutes from now. Tests keep running and their results are saved.",
        },
      ],
    };
  }

  const services = SERVICES.map((s) => {
    const components = s.components.map((c) => ({
      ...c,
      status: current[c.id],
      days: comp[c.id],
      uptime: uptime(comp[c.id]),
    }));
    const days = rollup(components.map((c) => c.days));
    return {
      ...s,
      status: components.map((c) => c.status).reduce(worst),
      days,
      uptime: uptime(days),
      components,
    };
  });
  const overall = services.map((s) => s.status).reduce(worst);
  const NAMES = Object.fromEntries(
    SERVICES.flatMap((s) => s.components.map((c) => [c.id, c.name])),
  );
  const ago = (min) => new Date(now - min * 60 * 1000).toISOString();
  const past = (id, kind, startMin, lenMin) => ({
    component: id,
    name: NAMES[id],
    kind,
    startedAt: ago(startMin),
    endedAt: ago(startMin - lenMin),
  });
  const live = Object.entries(current)
    .filter(([, st]) => st === "outage" || st === "degraded")
    .map(([id, st]) => ({
      component: id,
      name: NAMES[id],
      kind: st,
      startedAt: ago(40),
      endedAt: null,
    }));
  const outages = [
    ...live,
    past("queue", "degraded", 6 * 1440 + 200, 60),
    past("checks", "degraded", 12 * 1440 + 90, 25),
    past("ai", "outage", 19 * 1440 + 300, 55),
    past("dashboard", "outage", 30 * 1440 + 600, 18),
    past("website", "degraded", 30 * 1440 + 620, 12),
  ];
  return {
    generatedAt: new Date(now - 40 * 1000).toISOString(),
    overall,
    summary: SUMMARY.operational,
    incident,
    services,
    history: outages,
  };
}

export function mockStatus(name) {
  return build(name, Date.now());
}
