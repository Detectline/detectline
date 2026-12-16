/**
 * Graceful shutdown: shutting down idle, waiting for a running run, timeouts, a second signal.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { RunResult } from "@detectline/shared";
import { ActiveRun, createShutdown, INTERRUPTED_SUMMARY } from "./shutdown";

const PASSED: RunResult = { status: "passed", summary: "ok", steps: [] };
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const never = () => new Promise<void>(() => {});

function setup(over: { drainMs?: number; reportMs?: number; close?: () => Promise<void> } = {}) {
  const exits: number[] = [];
  const sent: RunResult[] = [];
  const activeRuns = new Set<ActiveRun>();
  const addRun = (
    send: (id: string, r: RunResult) => Promise<void> = async (_id, r) => void sent.push(r),
  ) => {
    const run = new ActiveRun("run-1", send, () => ({
      steps: [{ index: 0, action: "click", status: "passed", durationMs: 1 }] as never,
      durationMs: 42,
    }));
    activeRuns.add(run);
    return run;
  };
  const shutdown = createShutdown({
    closeWorker: over.close ?? (async () => {}),
    activeRuns,
    drainMs: over.drainMs ?? 5_000,
    reportMs: over.reportMs ?? 1_000,
    exit: (code) => exits.push(code),
    log: () => {},
  });
  return { exits, sent, activeRuns, addRun, shutdown };
}

describe("createShutdown", () => {
  it("shuts down without waiting when idle", async () => {
    const t = setup();
    await t.shutdown();
    assert.deepEqual(t.exits, [0]);
    assert.deepEqual(t.sent, []);
  });

  it("waits for a running run to finish and doesn't touch its result", async () => {
    let finish = () => {};
    const t = setup({ close: () => new Promise<void>((r) => (finish = r)) });
    const run = t.addRun();
    const done = t.shutdown();
    await tick();
    assert.deepEqual(t.exits, [], "must not exit while a run is in progress");
    await run.report(PASSED);
    t.activeRuns.delete(run);
    finish();
    await done;
    assert.deepEqual(t.sent, [PASSED]);
    assert.deepEqual(t.exits, [0]);
  });

  it("when the time is up it reports the run as error with its steps", async () => {
    const t = setup({ close: never, drainMs: 10 });
    t.addRun();
    await t.shutdown();
    assert.equal(t.sent.length, 1);
    assert.equal(t.sent[0]?.status, "error");
    assert.equal(t.sent[0]?.summary, INTERRUPTED_SUMMARY);
    assert.equal(t.sent[0]?.steps.length, 1);
    assert.equal(t.sent[0]?.durationMs, 42);
    assert.deepEqual(t.exits, [0]);
  });

  it("a second signal cuts the wait, exit happens once", async () => {
    const t = setup({ close: never, drainMs: 60_000 });
    t.addRun();
    const first = t.shutdown();
    await tick();
    assert.deepEqual(t.exits, []);
    await Promise.all([first, t.shutdown(), t.shutdown()]);
    assert.equal(t.sent.length, 1);
    assert.deepEqual(t.exits, [0]);
  });

  it("doesn't interrupt a run whose result is being sent, waits for the send", async () => {
    const t = setup({ close: never, drainMs: 10 });
    const run = t.addRun(async (_id, r) => {
      await tick(60);
      t.sent.push(r);
    });
    void run.report(PASSED);
    await t.shutdown();
    assert.deepEqual(t.sent, [PASSED]);
    assert.deepEqual(t.exits, [0]);
  });

  it("still shuts down if the report hangs or errors (exit 1)", async () => {
    const stuck = setup({ close: never, drainMs: 5, reportMs: 20 });
    stuck.addRun(never);
    await stuck.shutdown();
    assert.deepEqual(stuck.exits, [1]);

    const failing = setup({ close: never, drainMs: 5 });
    failing.addRun(() => Promise.reject(new Error("no api")));
    await failing.shutdown();
    assert.deepEqual(failing.exits, [1]);
  });

  it("still gives a running run time if the queue can't be closed", async () => {
    const t = setup({ close: () => Promise.reject(new Error("redis")), drainMs: 50 });
    t.addRun();
    const done = t.shutdown();
    await tick(15);
    assert.deepEqual(t.exits, []);
    await done;
    assert.equal(t.sent[0]?.status, "error");
  });
});

describe("ActiveRun", () => {
  it("a normal result arriving after the interruption isn't sent twice", async () => {
    const t = setup();
    const run = t.addRun();
    await run.interrupt();
    await run.report(PASSED);
    assert.deepEqual(
      t.sent.map((r) => r.status),
      ["error"],
    );
  });

  it("an error report can still go out after a result that couldn't be sent", async () => {
    const tried: string[] = [];
    const t = setup();
    const run = t.addRun(async (_id, r) => {
      tried.push(r.status);
      if (r.status === "passed") throw new Error("api -> 400");
    });
    await assert.rejects(run.report(PASSED));
    await run.report({ ...PASSED, status: "error" });
    assert.deepEqual(tried, ["passed", "error"]);
  });

  it("the interruption report matches the shared schema", async () => {
    const sent: RunResult[] = [];
    const run = new ActiveRun(
      "r",
      async (_id, r) => void sent.push(r),
      () => ({ steps: [], durationMs: 5 }),
    );
    await run.interrupt();
    assert.equal(RunResult.parse(sent[0]).status, "error");
  });
});
