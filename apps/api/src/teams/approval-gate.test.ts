import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { approvalGate, isUntrustedPr, policyOf, type GateInput } from "./approval-gate";

const base: GateInput = {
  hasWrite: true,
  actorIsBot: false,
  isMember: false,
  policy: "anyone",
  untrustedPr: false,
};
const gate = (over: Partial<GateInput>) => approvalGate({ ...base, ...over });

describe("approval rule", () => {
  it("without write access even a member doesn't pass", () => {
    for (const policy of ["anyone", "request", "members"] as const) {
      assert.deepEqual(gate({ hasWrite: false, isMember: true, policy }), {
        ok: false,
        reason: "no_write",
        joinRequest: false,
      });
    }
  });

  it("a member passes with every setting (fork and bot PRs included)", () => {
    for (const policy of ["anyone", "request", "members"] as const) {
      for (const untrustedPr of [false, true]) {
        assert.deepEqual(gate({ isMember: true, policy, untrustedPr }), {
          ok: true,
          asMember: true,
        });
      }
    }
  });

  it("anyone: write access is enough (the original behavior)", () => {
    assert.deepEqual(gate({ policy: "anyone" }), { ok: true, asMember: false });
  });

  it("request: a non-member doesn't pass, a join request opens", () => {
    assert.deepEqual(gate({ policy: "request" }), {
      ok: false,
      reason: "member_required",
      joinRequest: true,
    });
  });

  it("members: a non-member doesn't pass, no request opens", () => {
    assert.deepEqual(gate({ policy: "members" }), {
      ok: false,
      reason: "members_only",
      joinRequest: false,
    });
  });

  it("a fork or bot PR needs a member even with anyone (no request opens)", () => {
    assert.deepEqual(gate({ policy: "anyone", untrustedPr: true }), {
      ok: false,
      reason: "member_required",
      joinRequest: false,
    });
  });

  it("bots never count as members and get no requests", () => {
    assert.deepEqual(gate({ actorIsBot: true, isMember: true, policy: "anyone" }), {
      ok: false,
      reason: "member_required",
      joinRequest: false,
    });
    assert.deepEqual(gate({ actorIsBot: true, policy: "request" }), {
      ok: false,
      reason: "member_required",
      joinRequest: false,
    });
  });

  it("fork and bot PRs are recognized", () => {
    const repo = "acme/shop";
    assert.equal(
      isUntrustedPr({ head: { repo: { full_name: "acme/shop" } }, user: { type: "User" } }, repo),
      false,
    );
    assert.equal(
      isUntrustedPr({ head: { repo: { full_name: "ACME/Shop" } }, user: { type: "User" } }, repo),
      false,
    );
    assert.equal(
      isUntrustedPr(
        { head: { repo: { full_name: "mallory/shop" } }, user: { type: "User" } },
        repo,
      ),
      true,
    );
    assert.equal(isUntrustedPr({ head: { repo: null }, user: { type: "User" } }, repo), true);
    assert.equal(
      isUntrustedPr({ head: { repo: { full_name: "acme/shop" } }, user: { type: "Bot" } }, repo),
      true,
    );
    assert.equal(
      isUntrustedPr(
        { head: { repo: { full_name: "acme/shop" } }, user: { login: "dependabot[bot]" } },
        repo,
      ),
      true,
    );
  });

  it("an unknown setting falls back to the original behavior", () => {
    assert.equal(policyOf("request"), "request");
    assert.equal(policyOf(null), "anyone");
    assert.equal(policyOf("whatever"), "anyone");
  });
});
