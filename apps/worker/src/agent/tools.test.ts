import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { evaluateFormula, numbersIn, textMatchesAssertion } from "./tools";

describe("evaluateFormula", () => {
  it("applies the four operations and parenthesis precedence", () => {
    assert.equal(evaluateFormula("(1000 - 1000*0.10) * 1.20"), 1080);
    assert.equal(evaluateFormula("2+3*4"), 14);
    assert.equal(evaluateFormula("-5+10"), 5);
  });

  it("accepts the Turkish decimal comma and thousands dot", () => {
    assert.equal(evaluateFormula("1.000,50 * 2"), 2001);
    assert.equal(evaluateFormula("1000,5"), 1000.5);
  });

  it("rejects expressions other than numbers and operators (no eval)", () => {
    assert.throws(() => evaluateFormula("process.exit()"));
    assert.throws(() => evaluateFormula("(1+2"));
  });
});

describe("textMatchesAssertion / numbersIn", () => {
  it("treats different amount formats as equal", () => {
    assert.ok(textMatchesAssertion("Toplam: 1.080,00 TL", "1080 TL"));
    assert.ok(textMatchesAssertion("Total: 1,080.00 TL", "1.080,00 TL"));
  });

  it("respects digit boundaries: 80 TL isn't found inside 180 TL", () => {
    assert.equal(textMatchesAssertion("Kargo 180 TL", "80 TL"), false);
  });

  it("a sentence-ending period or comma doesn't break the match", () => {
    assert.ok(textMatchesAssertion("We charged $59.90.", "$59.90"));
    assert.ok(textMatchesAssertion("Lino Store asks you to pay $59.90.", "59.90"));
    assert.ok(textMatchesAssertion("Toplam 1.080,00 TL, KDV dahil", "1.080,00 TL"));
    assert.ok(textMatchesAssertion("Total: $59.90, VAT included", "$59.90"));
  });

  it("a part of a longer amount doesn't match", () => {
    assert.equal(textMatchesAssertion("We charged $159.90.", "$59.90"), false);
    assert.equal(textMatchesAssertion("We charged $59.901", "$59.90"), false);
    assert.equal(textMatchesAssertion("Price 1.59.90", "59.90"), false);
    assert.equal(textMatchesAssertion("Kargo 1,80 TL", "80 TL"), false);
  });

  it("turns amounts in the text into numbers", () => {
    assert.deepEqual(numbersIn("Ara toplam 1.000,00 TL, KDV 200,50 TL"), [1000, 200.5]);
  });
});
