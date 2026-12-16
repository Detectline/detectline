/** Admin API: input validation and token comparison. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MAX_TITLE, parseNewIncident, parseUpdate, sameToken } from "./admin";

const good = {
  title: "Tests are taking longer to start",
  impact: "minor",
  components: ["queue", "queue", "browsers"],
  body: "We're looking into it.",
};

describe("parseNewIncident", () => {
  it("valid input; components de-duplicated, default label", () => {
    const r = parseNewIncident(good);
    assert.ok(r.ok);
    assert.deepEqual(r.value, {
      title: "Tests are taking longer to start",
      impact: "minor",
      components: ["queue", "browsers"],
      body: "We're looking into it.",
      label: "Investigating",
    });
    const m = parseNewIncident({ ...good, impact: "maintenance" });
    assert.equal(m.ok && m.value.label, "In progress");
    const l = parseNewIncident({ ...good, label: "Identified" });
    assert.equal(l.ok && l.value.label, "Identified");
  });

  it("missing or invalid fields are rejected with a clear error", () => {
    const err = (input: unknown) => {
      const r = parseNewIncident(input);
      return r.ok ? null : r.error;
    };
    assert.equal(err({ ...good, title: "  " }), "title is required");
    assert.match(err({ ...good, title: "x".repeat(MAX_TITLE + 1) }) ?? "", /at most 120/);
    assert.match(err({ ...good, impact: "huge" }) ?? "", /impact must be one of/);
    assert.match(err({ ...good, components: [] }) ?? "", /components must be/);
    assert.match(err({ ...good, components: ["database"] }) ?? "", /components must be/);
    assert.equal(err({ ...good, body: undefined }), "body is required");
    assert.equal(err(null), "title is required");
  });
});

describe("parseUpdate", () => {
  it("label and text are required", () => {
    assert.deepEqual(parseUpdate({ label: " Monitoring ", body: "Recovering." }), {
      ok: true,
      value: { label: "Monitoring", body: "Recovering." },
    });
    assert.equal(parseUpdate({ body: "x" }).ok, false);
  });
});

describe("sameToken", () => {
  it("the same token matches; a different one or one of a different length doesn't", async () => {
    assert.equal(await sameToken("s3cret-token", "s3cret-token"), true);
    assert.equal(await sameToken("s3cret-token", "s3cret-tokeN"), false);
    assert.equal(await sameToken("short", "s3cret-token"), false);
    assert.equal(await sameToken("", "s3cret-token"), false);
  });
});
