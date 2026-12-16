import assert from "node:assert/strict";
import { describe, it } from "node:test";

for (const [k, v] of Object.entries({
  DATABASE_URL: "postgres://localhost:5432/unused",
  REDIS_URL: "redis://localhost:6379",
  INTERNAL_API_TOKEN: "test",
  BETTER_AUTH_SECRET: "x".repeat(32),
}))
  process.env[k] ??= v;
const { clientIpFrom } = await import("./client-ip");

describe("client IP", () => {
  it("X-Real-IP when the proxy is trusted, otherwise the connection's address", () => {
    assert.equal(clientIpFrom("203.0.113.7", "172.18.0.5", true), "203.0.113.7");
    assert.equal(clientIpFrom(" 2001:db8::1 ", "172.18.0.5", true), "2001:db8::1");
    assert.equal(clientIpFrom("203.0.113.7", "172.18.0.5", false), "172.18.0.5");
    assert.equal(clientIpFrom(undefined, "172.18.0.5", true), "172.18.0.5");
  });

  it("headers that aren't an IP or carry several addresses aren't trusted", () => {
    assert.equal(clientIpFrom("6.6.6.6, 203.0.113.7", "172.18.0.5", true), "172.18.0.5");
    assert.equal(clientIpFrom("evil", "172.18.0.5", true), "172.18.0.5");
    assert.equal(clientIpFrom(["203.0.113.7", "6.6.6.6"], "172.18.0.5", true), "203.0.113.7");
    assert.equal(clientIpFrom(undefined, undefined, true), "unknown");
  });
});
