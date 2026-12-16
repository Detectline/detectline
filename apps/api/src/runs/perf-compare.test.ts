import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { PagePerformance } from "@detectline/shared";
import { comparePage, median } from "./perf-compare";

const KB = 1024;
const page = (
  o: Partial<PagePerformance> & { total?: number; script?: number; image?: number } = {},
): PagePerformance => {
  const script = o.script ?? 200 * KB;
  const image = o.image ?? 250 * KB;
  const rest = 50 * KB;
  return {
    path: "/product",
    requests: 20,
    bytes: {
      total: o.total ?? script + image + rest,
      document: rest,
      script,
      stylesheet: 0,
      image,
      font: 0,
      other: 0,
      thirdParty: 0,
    },
    largest: o.largest ?? [{ url: "/app.js", type: "script", bytes: script }],
    lcpMs: o.lcpMs ?? 1200,
    cls: o.cls ?? 0.01,
    tbtMs: o.tbtMs ?? 100,
    ...(o.firstInputMs != null ? { firstInputMs: o.firstInputMs } : {}),
  };
};
const base = (n: number, o = {}) => Array.from({ length: n }, () => page(o));

describe("comparePage", () => {
  it("median", () => {
    assert.equal(median([3, 1, 2]), 2);
    assert.equal(median([4, 1, 2, 3]), 2.5);
    assert.equal(median([]), undefined);
  });

  it("no warning without a baseline", () => {
    assert.deepEqual(comparePage(page({ image: 5000 * KB }), []), []);
  });

  it("heavy image: weight warning, with the type and the new file", () => {
    const cur = page({
      image: 250 * KB + 3.6 * 1024 * KB,
      largest: [{ url: "/img/hero.png", type: "image", bytes: 3.6 * 1024 * KB }],
    });
    const w = comparePage(cur, base(1));
    assert.equal(w.length, 1);
    assert.equal(w[0]!.kind, "weight");
    assert.match(w[0]!.message, /\+3\.6 MB images; largest new file hero\.png 3\.6 MB/);
  });

  it("small growth gives no warning (+20% and +200 KB are both required)", () => {
    assert.deepEqual(comparePage(page({ image: 400 * KB }), base(3)), []);
  });

  it("script +100 KB: script warning", () => {
    const w = comparePage(page({ script: 330 * KB, image: 120 * KB }), base(3));
    assert.deepEqual(
      w.map((x) => x.kind),
      ["script"],
    );
  });

  it("CLS and TBT: at least 3 baseline measurements required", () => {
    const cur = page({ cls: 0.25, tbtMs: 700 });
    assert.deepEqual(comparePage(cur, base(2)), []);
    assert.deepEqual(
      comparePage(cur, base(3)).map((x) => x.kind),
      ["cls", "tbt"],
    );
  });

  it("LCP: not compared if the agent interacted early", () => {
    assert.deepEqual(
      comparePage(page({ lcpMs: 4000 }), base(3)).map((x) => x.kind),
      ["lcp"],
    );
    assert.deepEqual(comparePage(page({ lcpMs: 4000, firstInputMs: 800 }), base(3)), []);
  });
});
