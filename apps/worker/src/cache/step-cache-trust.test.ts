/**
 * Step cache reliability: a record is replayed only after two passing runs in a row with the same
 * sequence; old plain array records count as one run; the HIT / MISS report.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Redis } from "ioredis";
import { buildStepCacheReport } from "../agent/replay";
import {
  MemoryStepCache,
  RedisStepCache,
  normalizeCachedStep,
  type CachedStep,
} from "./step-cache";

const A: CachedStep[] = [
  { tool: "click", input: { role: "link", name: "Cart" }, path: "/" },
  { tool: "click", input: { role: "button", name: "Checkout" }, path: "/cart" },
];
const B: CachedStep[] = [{ tool: "click", input: { role: "link", name: "Shop" }, path: "/" }];

/** The two ioredis calls used, in memory. */
function fakeRedis(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  return {
    store,
    redis: {
      get: async (k: string) => store.get(k) ?? null,
      set: async (k: string, v: string) => {
        store.set(k, v);
        return "OK";
      },
    } as unknown as Redis,
  };
}

describe("step cache: consistent runs in a row", () => {
  for (const [name, make] of [
    ["memory", () => new MemoryStepCache()],
    ["redis", () => new RedisStepCache(fakeRedis().redis)],
  ] as const) {
    it(`${name}: replayed after two consistent runs, the counter resets when the sequence changes`, async () => {
      const cache = make();
      assert.deepEqual(await cache.lookup("k"), { steps: null, miss: "no_entry" });
      await cache.save("k", A);
      assert.deepEqual(await cache.lookup("k"), { steps: null, passes: 1, miss: "unconfirmed" });
      assert.equal(await cache.get("k"), null);
      // The sequence counts as the same even if page paths differ
      await cache.save(
        "k",
        A.map((s) => ({ ...s, path: "/other" })),
      );
      const hit = await cache.lookup("k");
      assert.equal(hit.passes, 2);
      assert.equal(hit.steps?.length, 2);
      assert.equal(hit.steps?.[1]?.path, "/other");
      await cache.save("k", B);
      assert.deepEqual(await cache.lookup("k"), { steps: null, passes: 1, miss: "unconfirmed" });
    });
  }

  it("an old plain array record counts as one run; confirmed when the same sequence arrives", async () => {
    const { redis } = fakeRedis({ k: JSON.stringify(A.map(({ path: _p, ...s }) => s)) });
    const cache = new RedisStepCache(redis);
    assert.equal((await cache.lookup("k")).miss, "unconfirmed");
    await cache.save("k", A);
    assert.equal((await cache.lookup("k")).passes, 2);
  });

  it("a broken record and a redis error count as no record", async () => {
    const { redis } = fakeRedis({ k: "{bozuk" });
    assert.equal((await new RedisStepCache(redis).lookup("k")).miss, "no_entry");
    const failing = {
      get: async () => {
        throw new Error("down");
      },
    } as unknown as Redis;
    assert.equal((await new RedisStepCache(failing).lookup("k")).miss, "no_entry");
  });

  it("normalizeCachedStep adds the page path, drops sensitive steps", () => {
    assert.deepEqual(
      normalizeCachedStep("click", { role: "link", name: "Cart" }, "http://x", false, "/"),
      {
        tool: "click",
        input: { role: "link", name: "Cart" },
        path: "/",
      },
    );
    assert.equal(normalizeCachedStep("fill", { name: "Password" }, "http://x", false, "/"), null);
  });
});

describe("buildStepCacheReport", () => {
  const usage = {
    modelCalls: 2,
    inputTokens: 1000,
    outputTokens: 200,
    cacheReadTokens: 600,
    cacheWriteTokens: 200,
  };

  it("no report when the cache is off", () => {
    assert.equal(buildStepCacheReport(null, null, usage), undefined);
  });

  it("no record / unconfirmed: miss and its reason", () => {
    assert.deepEqual(buildStepCacheReport({ steps: null, miss: "no_entry" }, null, usage), {
      status: "miss",
      reason: "no_entry",
      cachedSteps: 0,
      replayedSteps: 0,
    });
    assert.deepEqual(
      buildStepCacheReport({ steps: null, passes: 1, miss: "unconfirmed" }, null, usage),
      { status: "miss", reason: "unconfirmed", passes: 1, cachedSteps: 0, replayedSteps: 0 },
    );
  });

  it("hit, partial and the estimated tokens saved", () => {
    const lookup = { steps: A, passes: 2 };
    assert.deepEqual(buildStepCacheReport(lookup, { stop: "completed", replayed: 2 }, usage), {
      status: "hit",
      passes: 2,
      cachedSteps: 2,
      replayedSteps: 2,
      // per model call (1000 + 200 + 600 + 200) / 2 = 1000 tokens
      estimatedSavedTokens: 2000,
    });
    assert.deepEqual(buildStepCacheReport(lookup, { stop: "page_changed", replayed: 1 }, usage), {
      status: "partial",
      reason: "page_changed",
      passes: 2,
      cachedSteps: 2,
      replayedSteps: 1,
      estimatedSavedTokens: 1000,
    });
    assert.equal(
      buildStepCacheReport(lookup, { stop: "target_missing", replayed: 0 }, usage)?.status,
      "miss",
    );
  });
});
