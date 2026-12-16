import assert from "node:assert/strict";
import { test } from "node:test";
import { componentStates, type StatusInput } from "./status-states";

const ok: StatusInput = {
  reachable: true,
  problems: [],
  oldestQueuedMinutes: null,
  runsEnabled: true,
  githubEnabled: true,
};

test("everything operational when there are no problems", () => {
  assert.deepEqual(componentStates(ok), {
    dashboard: "operational",
    events: "operational",
    checks: "operational",
    queue: "operational",
    browsers: "operational",
    ai: "operational",
  });
});

test("everything outage if the monitor didn't run (database / Redis)", () => {
  const s = componentStates({ ...ok, reachable: false });
  assert.ok(Object.values(s).every((v) => v === "outage"));
});

test("queue: degraded over 15 min, outage at 60 min and above", () => {
  assert.equal(
    componentStates({ ...ok, problems: ["queue_stalled"], oldestQueuedMinutes: 20 }).queue,
    "degraded",
  );
  assert.equal(
    componentStates({ ...ok, problems: ["queue_stalled"], oldestQueuedMinutes: 60 }).queue,
    "outage",
  );
});

test("no worker is outage, runs with internal errors make ai degraded, api 500s make dashboard and GitHub degraded", () => {
  const s = componentStates({ ...ok, problems: ["worker_down", "run_errors", "api_errors"] });
  assert.equal(s.browsers, "outage");
  assert.equal(s.ai, "degraded");
  assert.equal(s.dashboard, "degraded");
  assert.equal(s.events, "degraded");
  assert.equal(s.checks, "degraded");
  assert.equal(s.queue, "operational");
});

test("with runs off the test components are maintenance (even if the worker isn't running)", () => {
  const s = componentStates({ ...ok, runsEnabled: false, problems: ["worker_down"] });
  assert.equal(s.queue, "maintenance");
  assert.equal(s.browsers, "maintenance");
  assert.equal(s.ai, "maintenance");
  assert.equal(s.dashboard, "operational");
});

test("with the GitHub App off events and checks are outage; backup problems don't affect components", () => {
  const s = componentStates({ ...ok, githubEnabled: false, problems: ["backup_stale"] });
  assert.equal(s.events, "outage");
  assert.equal(s.checks, "outage");
  assert.equal(s.dashboard, "operational");
});
