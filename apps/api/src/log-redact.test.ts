import assert from "node:assert/strict";
import { test } from "node:test";
import { redactUrl } from "./log-redact";

test("password reset and invitation keys are hidden", () => {
  assert.equal(
    redactUrl("/api/auth/reset-password/abc123?callbackURL=%2Freset-password"),
    "/api/auth/reset-password/[redacted]?callbackURL=[redacted]",
  );
  assert.equal(redactUrl("/invitations/tok_9/accept"), "/invitations/[redacted]/accept");
});

test("token, code and state in the query are hidden; others stay", () => {
  assert.equal(
    redactUrl("/api/auth/verify-email?token=eyJ.x.y&callbackURL=/dashboard"),
    "/api/auth/verify-email?token=[redacted]&callbackURL=[redacted]",
  );
  assert.equal(
    redactUrl("/github/callback?code=g1&state=s2&installation_id=5"),
    "/github/callback?code=[redacted]&state=[redacted]&installation_id=5",
  );
  assert.equal(redactUrl("/me/runs?status=failed&page=2"), "/me/runs?status=failed&page=2");
  assert.equal(redactUrl("/health"), "/health");
});
