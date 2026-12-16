import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  can,
  canChangeRole,
  canLeave,
  canRemove,
  canSetLimit,
  invitableRoles,
  TEAM_ROLES,
  type TeamAction,
} from "./roles";

// The approved permission table: update this test deliberately if it changes
const MATRIX: Record<TeamAction, [owner: boolean, moderator: boolean, member: boolean]> = {
  "spending.manage": [true, false, false],
  "model.key": [true, false, false],
  "team.delete": [true, false, false],
  "team.rename": [true, false, false],
  "roles.change": [true, false, false],
  "installation.link": [true, false, false],
  "approvals.policy": [true, false, false],
  "security.policy": [true, false, false],
  "members.invite": [true, true, false],
  "members.remove": [true, true, false],
  "project.settings": [true, true, false],
  "runs.view": [true, true, true],
  "runs.start": [true, true, true],
  "bugs.mark": [true, true, true],
};

describe("team permissions", () => {
  it("each role can do exactly the approved actions", () => {
    for (const [action, allowed] of Object.entries(MATRIX)) {
      TEAM_ROLES.forEach((role, i) => {
        assert.equal(can(role, action as TeamAction), allowed[i], `${role} ${action}`);
      });
    }
  });

  it("invitations: the owner invites moderators and members, a moderator only members", () => {
    assert.deepEqual(invitableRoles("owner"), ["moderator", "member"]);
    assert.deepEqual(invitableRoles("moderator"), ["member"]);
    assert.deepEqual(invitableRoles("member"), []);
  });

  it("removal: the owner removes everyone (except the owner), a moderator only members", () => {
    assert.equal(canRemove("owner", "moderator"), true);
    assert.equal(canRemove("owner", "member"), true);
    assert.equal(canRemove("owner", "owner"), false);
    assert.equal(canRemove("moderator", "member"), true);
    assert.equal(canRemove("moderator", "moderator"), false);
    assert.equal(canRemove("moderator", "owner"), false);
    assert.equal(canRemove("member", "member"), false);
  });

  it("only the owner changes roles; the owner role isn't given or taken", () => {
    assert.equal(canChangeRole("owner", "member", "moderator"), true);
    assert.equal(canChangeRole("owner", "moderator", "member"), true);
    assert.equal(canChangeRole("owner", "member", "owner"), false);
    assert.equal(canChangeRole("owner", "owner", "member"), false);
    assert.equal(canChangeRole("moderator", "member", "moderator"), false);
    assert.equal(canChangeRole("member", "member", "moderator"), false);
  });

  it("the owner can't leave the team, others can", () => {
    assert.equal(canLeave("owner"), false);
    assert.equal(canLeave("moderator"), true);
    assert.equal(canLeave("member"), true);
  });

  it("spending limits: the owner sets them for moderators and members, a moderator only for members; none for the owner", () => {
    assert.equal(canSetLimit("owner", "moderator"), true);
    assert.equal(canSetLimit("owner", "member"), true);
    assert.equal(canSetLimit("owner", "owner"), false);
    assert.equal(canSetLimit("moderator", "member"), true);
    assert.equal(canSetLimit("moderator", "moderator"), false);
    assert.equal(canSetLimit("moderator", "owner"), false);
    assert.equal(canSetLimit("member", "member"), false);
  });
});
