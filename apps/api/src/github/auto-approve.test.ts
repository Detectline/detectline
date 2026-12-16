import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { autoApproveCheck } from "./auto-approve-rules";

const pending = {
  status: "pending",
  trigger: "auto",
  estimateUsd: 0.4,
  devices: ["desktop"] as ("desktop" | "galaxy_s24")[],
};

describe("auto-approve conditions", () => {
  it("not approved when off, over the limit or the request isn't automatic", () => {
    assert.deepEqual(autoApproveCheck(pending, null), { ok: false, reason: "off" });
    assert.deepEqual(autoApproveCheck(pending, 0.5), { ok: true });
    assert.deepEqual(autoApproveCheck(pending, 0.4), { ok: true }, "equal to the limit passes");
    assert.deepEqual(autoApproveCheck(pending, 0.39), { ok: false, reason: "over_limit" });
    assert.deepEqual(autoApproveCheck({ ...pending, trigger: "comment" }, 5), {
      ok: false,
      reason: "not_auto",
    });
    assert.deepEqual(autoApproveCheck({ ...pending, status: "approved" }, 5), {
      ok: false,
      reason: "not_auto",
    });
  });

  it("the total across all devices counts", () => {
    const two = { ...pending, devices: ["desktop", "galaxy_s24"] as ("desktop" | "galaxy_s24")[] };
    assert.deepEqual(autoApproveCheck(two, 0.5), { ok: false, reason: "over_limit" });
    assert.deepEqual(autoApproveCheck(two, 0.8), { ok: true });
  });
});
