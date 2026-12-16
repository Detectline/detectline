import assert from "node:assert/strict";
import { describe, it } from "node:test";

// invitations.ts imports db: placeholder values (no database connection)
for (const [k, v] of Object.entries({
  DATABASE_URL: "postgres://localhost:5432/unused",
  REDIS_URL: "redis://localhost:6379",
  INTERNAL_API_TOKEN: "test",
  BETTER_AUTH_SECRET: "x".repeat(32),
}))
  process.env[k] ??= v;
const { hashToken, invitationState, isTokenShape, normalizeEmail } = await import("./invitations");

const now = new Date("2026-11-22T12:00:00Z");
const pending = {
  email: "ali@shop.test",
  expiresAt: new Date("2026-11-29T12:00:00Z"),
  acceptedAt: null,
  revokedAt: null,
};

describe("invitation status", () => {
  it("a pending invitation can only be accepted with the invited email (case-insensitive)", () => {
    assert.equal(invitationState(pending, "Ali@Shop.test ", now), "ok");
    assert.equal(invitationState(pending, "veli@shop.test", now), "wrong_email");
  });

  it("single-use: an accepted, cancelled or expired link doesn't work", () => {
    assert.equal(
      invitationState({ ...pending, acceptedAt: now }, "ali@shop.test", now),
      "accepted",
    );
    assert.equal(invitationState({ ...pending, revokedAt: now }, "ali@shop.test", now), "revoked");
    assert.equal(
      invitationState(
        { ...pending, expiresAt: new Date("2026-11-22T11:59:59Z") },
        "ali@shop.test",
        now,
      ),
      "expired",
    );
    assert.equal(invitationState(null, "ali@shop.test", now), "invalid");
  });

  it("cancellation and acceptance come before the expiry check (the right message)", () => {
    const old = { ...pending, expiresAt: new Date("2026-01-01T00:00:00Z") };
    assert.equal(invitationState({ ...old, acceptedAt: now }, "ali@shop.test", now), "accepted");
    assert.equal(invitationState({ ...old, revokedAt: now }, "ali@shop.test", now), "revoked");
  });

  it("token: malformed values are rejected, the stored value isn't the token itself", () => {
    const token = "a".repeat(43);
    assert.equal(isTokenShape(token), true);
    assert.equal(isTokenShape("a".repeat(42)), false);
    assert.equal(isTokenShape(`${"a".repeat(42)}/`), false);
    assert.equal(hashToken(token).length, 64);
    assert.notEqual(hashToken(token), token);
    assert.equal(normalizeEmail("  X@Y.Z "), "x@y.z");
  });
});
