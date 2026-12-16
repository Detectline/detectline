import assert from "node:assert/strict";
import { test } from "node:test";
import { backgroundCount, drainBackground, trackBackground } from "./background";

test("on shutdown running work is awaited and removed from the list when done", async () => {
  let finished = false;
  void trackBackground(new Promise((r) => setTimeout(() => r((finished = true)), 50)));
  void trackBackground(Promise.reject(new Error("x"))).catch(() => {});
  assert.ok(backgroundCount() >= 1);
  await drainBackground(1000);
  assert.equal(finished, true);
  assert.equal(backgroundCount(), 0);
});

test("work that doesn't finish is abandoned when time runs out", async () => {
  void trackBackground(new Promise(() => {}));
  const t = Date.now();
  await drainBackground(50);
  assert.ok(Date.now() - t < 500);
});
