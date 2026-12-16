/** Model rate limit: the shared gate, gradual opening, quota tracking and 429/5xx behavior. */
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, afterEach, beforeEach, describe, it } from "node:test";

type Reply = { status: number; headers?: Record<string, string>; delayMs?: number };
let handler: (model: string) => Reply = () => ({ status: 200 });
let calls: { at: number; model: string }[] = [];
let inFlight = 0;
let maxInFlight = 0;

const server: Server = createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    const { model } = JSON.parse(raw) as { model: string };
    calls.push({ at: Date.now(), model });
    maxInFlight = Math.max(maxInFlight, ++inFlight);
    const r = handler(model);
    setTimeout(() => {
      inFlight -= 1;
      res.writeHead(r.status, { "content-type": "application/json", ...r.headers });
      res.end(
        r.status === 200
          ? JSON.stringify({
              id: "m",
              type: "message",
              role: "assistant",
              model,
              content: [],
              usage: { input_tokens: 1000, output_tokens: 10 },
            })
          : JSON.stringify({ type: "error", error: { type: "x", message: "busy" } }),
      );
    }, r.delayMs ?? 5);
  });
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
process.env.ANTHROPIC_API_KEY = "fake-key";

const { decide, retryAfterMs } = await import("./model");
const {
  ModelCapacityError,
  ModelGate,
  RedisSharedPause,
  setSharedPause,
  WaitBudget,
  waitForModel,
} = await import("./model-gate");

let n = 0;
let model = "";
beforeEach(() => {
  // Each test uses its own gate
  model = `claude-haiku-test-${n++}`;
  calls = [];
  maxInFlight = 0;
  handler = () => ({ status: 200 });
});
afterEach(() => setSharedPause(null));
after(() => {
  server.closeAllConnections();
  server.close();
});

const ask = (budgetMs = 60_000, m = model) => {
  const budget = new WaitBudget(Date.now(), budgetMs);
  return { budget, result: decide("s", [{ role: "user", content: "x" }], [], m, budget) };
};
const gap = (from: number, to: number) => calls[to]!.at - calls[from]!.at;

describe("model rate limit", { timeout: 60_000 }, () => {
  it("on a 429 everyone waits the given time, then it opens gradually with a single call", async () => {
    let limited = true;
    handler = () =>
      limited
        ? { status: 429, headers: { "retry-after": "2" }, delayMs: 50 }
        : { status: 200, delayMs: 40 };
    const all = Array.from({ length: 8 }, () => ask());
    while (calls.length < 8) await new Promise((r) => setTimeout(r, 5));
    assert.equal(calls.length, 8);
    // Let responses come in: a call arriving after the gate closed must wait too
    await new Promise((r) => setTimeout(r, 400));
    limited = false;
    maxInFlight = 0;
    const late = ask();
    await Promise.all([...all, late].map((a) => a.result));
    assert.equal(calls.length, 17, "no call was tried during the wait");
    assert.ok(gap(7, 8) >= 1_000, `${gap(7, 8)} ms`);
    // 1, then 2, then 4: the second wave doesn't start before the first response
    assert.ok(gap(8, 9) >= 35, "a single attempt first");
    assert.ok(gap(8, 11) >= 75, "then at most two");
    assert.ok(maxInFlight <= 8);
    assert.ok(all[0]!.budget.waitedMs >= 900);
  });

  it("a 429 lasting longer than 5 retries doesn't drop the run", async () => {
    let left = 7;
    handler = () =>
      left-- > 0 ? { status: 429, headers: { "retry-after-ms": "120" } } : { status: 200 };
    await ask().result;
    assert.equal(calls.length, 8);
  });

  it("the wait grows on a 429 without a time", async () => {
    let left = 2;
    handler = () => ({ status: left-- > 0 ? 429 : 200 });
    await ask().result;
    assert.ok(gap(0, 1) >= 1_950 && gap(0, 1) < 3_900, `${gap(0, 1)}`);
    assert.ok(gap(1, 2) >= 3_950, `${gap(1, 2)}`);
  });

  it("a wait that will clearly exceed the budget ends right away; times over 60 s are honored", async () => {
    handler = () => ({ status: 429, headers: { "retry-after": "90" } });
    const started = Date.now();
    await assert.rejects(ask(75_000).result, ModelCapacityError);
    assert.ok(Date.now() - started < 2_000);
    assert.equal(calls.length, 1);
    // While closed, a new call is rejected without sending a request
    await assert.rejects(ask(75_000).result, /run it again in a few minutes/);
    assert.equal(calls.length, 1);
  });

  it("the total wait doesn't exceed the budget", async () => {
    handler = () => ({ status: 429, headers: { "retry-after-ms": "300" } });
    const started = Date.now();
    const a = ask(1_000);
    await assert.rejects(a.result, ModelCapacityError);
    assert.ok(Date.now() - started < 2_500);
    assert.ok(a.budget.waitedMs <= 1_600);
  });

  it("no wait if the server says not to retry", async () => {
    handler = () => ({ status: 429, headers: { "x-should-retry": "false", "retry-after": "1" } });
    await assert.rejects(ask().result, ModelCapacityError);
    assert.equal(calls.length, 1);
  });

  it("slows down before a 429 when the remaining quota isn't enough", async () => {
    // A bucket refilling 2000 tokens per second; the per-call estimate drops from 3000 to 1000
    handler = () => ({
      status: 200,
      headers: {
        "anthropic-ratelimit-input-tokens-limit": "120000",
        "anthropic-ratelimit-input-tokens-remaining": "0",
      },
    });
    await ask().result;
    const a = ask();
    await a.result;
    assert.ok(gap(0, 1) >= 1_000 && gap(0, 1) < 4_000, `${gap(0, 1)} ms`);
    assert.ok(a.budget.waitedMs >= 900);
  });

  it("doesn't wait with quota left; malformed headers are ignored", async () => {
    for (const [limit, remaining] of [
      ["120000", "100000"],
      ["abc", "0"],
      ["0", "0"],
      ["", ""],
    ]) {
      model = `claude-haiku-test-${n++}`;
      handler = () => ({
        status: 200,
        headers: {
          "anthropic-ratelimit-input-tokens-limit": limit!,
          "anthropic-ratelimit-input-tokens-remaining": remaining!,
        },
      });
      await ask().result;
      const started = Date.now();
      await Promise.all([ask().result, ask().result, ask().result]);
      assert.ok(Date.now() - started < 2_500);
    }
  });

  it("models don't make each other wait", async () => {
    const other = `${model}-b`;
    handler = (m) =>
      m === model ? { status: 429, headers: { "retry-after": "30" } } : { status: 200 };
    const blocked = ask(100);
    await assert.rejects(blocked.result, ModelCapacityError);
    await ask(100, other).result;
  });

  it("5xx: waits and retries 5 times, doesn't close the gate", async () => {
    let left = 2;
    handler = () => ({ status: left-- > 0 ? 529 : 200 });
    const a = ask();
    await a.result;
    assert.equal(calls.length, 3);
    assert.ok(gap(0, 1) >= 350 && gap(1, 2) >= 700);
    assert.ok(a.budget.waitedMs < 400, "a 5xx wait isn't added to the time");

    calls = [];
    handler = () => ({ status: 500, headers: { "retry-after-ms": "10" } });
    await assert.rejects(ask().result, /500/);
    assert.equal(calls.length, 6);
  });

  it("400 isn't retried and releases the permit", async () => {
    handler = () => ({ status: 400 });
    await assert.rejects(ask().result, /400/);
    assert.equal(calls.length, 1);
    handler = () => ({ status: 200 });
    await ask().result;
  });

  it("the gate doesn't lock if the single attempt during opening gets a 5xx", async () => {
    const replies: Reply[] = [
      { status: 429, headers: { "retry-after-ms": "100" } },
      { status: 400 },
    ];
    handler = () => replies.shift() ?? { status: 200 };
    const a = ask();
    const b = ask();
    const done = await Promise.allSettled([a.result, b.result]);
    assert.equal(done.filter((d) => d.status === "fulfilled").length, 1);
    await ask(1_000).result;
  });
});

describe("WaitBudget", () => {
  it("the wait is added to the time up to a limit; it can wait while time remains", () => {
    const end = Date.now() + 100_000;
    const b = new WaitBudget(end, 75_000);
    assert.equal(b.deadline, end);
    assert.ok(b.remainingMs > 174_000);
    b.add(40_000);
    assert.equal(b.deadline, end + 40_000);
    assert.equal(b.exhausted, false);
    b.add(40_000);
    assert.equal(b.deadline, end + 75_000);
    assert.equal(b.exhausted, true);
    // Waited 80 s but time isn't up: the run continues
    assert.ok(b.remainingMs > 174_000);
  });
});

describe("retry-after", () => {
  it("seconds, milliseconds, dates and malformed values", () => {
    const of = (h: Record<string, string>) => retryAfterMs(new Headers(h));
    assert.equal(of({ "retry-after": "2" }), 2_000);
    assert.equal(of({ "retry-after": "1", "retry-after-ms": "1500" }), 1_500);
    assert.equal(of({ "retry-after": "bogus" }), undefined);
    assert.equal(of({}), undefined);
    const date = of({ "retry-after": new Date(Date.now() + 5_000).toUTCString() })!;
    assert.ok(date > 3_000 && date <= 5_000);
  });
});

/** An in-memory fake Redis with TTLs. */
function fakeRedis() {
  const ends = new Map<string, number>();
  return {
    status: "ready",
    ends,
    pttl: async (k: string) => (ends.has(k) ? Math.max(-2, ends.get(k)! - Date.now()) : -2),
    set: async (k: string, _v: string, _px: "PX", ms: number) => ends.set(k, Date.now() + ms),
  };
}

describe("waiting across workers", { timeout: 30_000 }, () => {
  it("one worker's 429 makes the other wait too; a short time doesn't override a long one", async () => {
    const redis = fakeRedis();
    const one = new ModelGate("m", () => new RedisSharedPause(redis));
    const two = new ModelGate("m", () => new RedisSharedPause(redis));
    (await one.acquire(1_000)).rateLimited(900);
    await new Promise((r) => setTimeout(r, 50));
    await new RedisSharedPause(redis).extend("m", 100);
    const started = Date.now();
    const p = await two.acquire(5_000);
    assert.ok(Date.now() - started >= 700, `${Date.now() - started}`);
    p.failed();
    assert.equal(await new ModelGate("other", () => new RedisSharedPause(redis)).closedForMs(), 0);
  });

  it("the call goes on if Redis errors, hangs or isn't connected", async () => {
    const broken = { ...fakeRedis(), pttl: () => Promise.reject(new Error("down")) };
    const hung = { ...fakeRedis(), pttl: () => new Promise<number>(() => {}) };
    const offline = { ...hung, status: "reconnecting" };
    for (const redis of [broken, hung, offline]) {
      const started = Date.now();
      const gate = new ModelGate("m", () => new RedisSharedPause(redis));
      (await gate.acquire(1_000)).rateLimited(100);
      (await gate.acquire(1_000)).failed();
      assert.ok(Date.now() - started < 1_000);
    }
  });

  it("waitForModel returns when the gate opens or the time runs out", async () => {
    const redis = fakeRedis();
    setSharedPause(new RedisSharedPause(redis));
    const started = Date.now();
    await waitForModel(model, 1_000);
    assert.ok(Date.now() - started < 400, "doesn't wait when the gate is open");
    const m2 = `${model}-2`;
    redis.ends.set(`detectline:model-pause:${m2}`, Date.now() + 500);
    await waitForModel(m2, 5_000);
    assert.ok(Date.now() - started >= 450 && Date.now() - started < 2_500);
    const m3 = `${model}-3`;
    redis.ends.set(`detectline:model-pause:${m3}`, Date.now() + 60_000);
    const t = Date.now();
    await waitForModel(m3, 300);
    assert.ok(Date.now() - t < 1_500);
  });
});
