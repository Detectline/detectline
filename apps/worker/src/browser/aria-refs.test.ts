/**
 * The view with refs: the tree in AI mode is brought close to today's format; refs stay only on unnamed
 * and same-named interactive controls.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { compactAiSnapshot } from "./aria-refs";

const AI = `- generic [active] [ref=e1]:
  - heading "Shop" [level=1] [ref=e2]
  - generic [ref=e3]:
    - heading "Blue mug" [level=2] [ref=e4]
    - paragraph [ref=e5]: $10
    - button "Add to cart" [ref=e6] [cursor=pointer]
    - button [ref=e7]
  - generic [ref=e9]:
    - heading "Red mug" [level=2] [ref=e10]
    - button "Add to cart" [ref=e12]
    - link "Details" [ref=e13]:
      - /url: /red
  - generic [ref=e14]: Free shipping
  - checkbox "Gift wrap" [checked] [ref=e15]
  - iframe [ref=e18]:
    - generic [ref=f1e1]:
      - button "Pay" [ref=f1e2]
      - button "Details" [ref=f1e3]`;

describe("compactAiSnapshot", () => {
  it("wrappers are dropped, iframe contents aren't shown, refs only where needed", () => {
    const { text, refs } = compactAiSnapshot(AI);
    assert.equal(
      text,
      `- heading "Shop" [level=1]
- heading "Blue mug" [level=2]
- paragraph: $10
- button "Add to cart" [ref=e6]
- button [ref=e7]
- heading "Red mug" [level=2]
- button "Add to cart" [ref=e12]
- link "Details":
  - /url: /red
- text: Free shipping
- checkbox "Gift wrap" [checked]
- iframe`,
    );
    // "Details" inside the iframe isn't in the view: the link on the page counts as unique
    assert.deepEqual(refs, ["e6", "e7", "e12"]);
  });

  it("the same name in a different role needs no ref", () => {
    const { refs } = compactAiSnapshot(`- button "Save" [ref=e1]\n- link "Save" [ref=e2]`);
    assert.deepEqual(refs, []);
  });

  it("nth / hint from the model are dropped: only the ref resolution can set them", async () => {
    const { withoutWorkerFields } = await import("../agent/tools");
    assert.deepEqual(
      withoutWorkerFields({ role: "button", name: "", nth: 4, hint: "in:Cart", ref: "e3" }),
      { role: "button", name: "", ref: "e3" },
    );
    const plain = { role: "button", name: "Pay" };
    assert.equal(withoutWorkerFields(plain), plain);
  });
});
