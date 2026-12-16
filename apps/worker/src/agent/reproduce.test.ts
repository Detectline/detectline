/**
 * Fail-open rules for reproduction (without a browser): without evidence, without enough time or if the
 * session can't open, the result is inconclusive; it never throws.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { reproduceFailure, type ReproduceDeps } from "./reproduce";

const deps = (over: Partial<ReproduceDeps> = {}): ReproduceDeps => ({
  calls: [{ step: 0, tool: "assert_text", input: { text: "Total" }, ok: false }],
  pageProblems: [],
  baseUrl: "http://shop.test/",
  packs: [],
  access: { accounts: [] },
  session: {},
  headless: true,
  deadline: Date.now() + 60_000,
  previewReadyTimeoutMs: 0,
  open: async () => {
    throw new Error("couldn't open the browser");
  },
  ...over,
});

describe("reproduceFailure", () => {
  it("without evidence, inconclusive without opening the browser (no_evidence)", async () => {
    let opened = false;
    const r = await reproduceFailure(
      deps({
        calls: [{ step: 0, tool: "click", input: {}, ok: true }],
        open: async () => {
          opened = true;
          throw new Error("must not open");
        },
      }),
    );
    assert.equal(r.status, "inconclusive");
    assert.equal(r.reason, "no_evidence");
    assert.equal(opened, false);
  });

  it("doesn't start if the remaining time isn't enough (timeout)", async () => {
    const r = await reproduceFailure(deps({ deadline: Date.now() + 1000 }));
    assert.equal(r.status, "inconclusive");
    assert.equal(r.reason, "timeout");
  });

  it("doesn't throw if the session can't open (error)", async () => {
    const r = await reproduceFailure(deps());
    assert.equal(r.status, "inconclusive");
    assert.equal(r.reason, "error");
    assert.deepEqual(r.pageProblems, { original: 0, seenAgain: 0 });
  });
});
