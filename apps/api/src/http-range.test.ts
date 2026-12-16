import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseRange } from "./http-range";

describe("parseRange", () => {
  it("the whole file without a header or with multiple ranges", () => {
    assert.equal(parseRange(undefined, 1000), null);
    assert.equal(parseRange("bytes=0-1,5-9", 1000), null);
  });
  it("a single range", () => {
    assert.deepEqual(parseRange("bytes=0-", 1000), { start: 0, end: 999 });
    assert.deepEqual(parseRange("bytes=100-199", 1000), { start: 100, end: 199 });
    assert.deepEqual(parseRange("bytes=900-5000", 1000), { start: 900, end: 999 });
    assert.deepEqual(parseRange("bytes=-100", 1000), { start: 900, end: 999 });
  });
  it("a range outside the file is 416", () => {
    assert.equal(parseRange("bytes=1000-", 1000), "invalid");
    assert.equal(parseRange("bytes=50-10", 1000), "invalid");
  });
});
