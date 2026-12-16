import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeDisplayName } from "./display-name";

test("normal names are accepted and whitespace is collapsed", () => {
  assert.equal(normalizeDisplayName("  Eren   Menteş "), "Eren Menteş");
  assert.equal(normalizeDisplayName("J. R. R. Tolkien"), "J. R. R. Tolkien");
  assert.equal(normalizeDisplayName("john.doe"), "john.doe");
  assert.equal(normalizeDisplayName("Ayşe-Nur O'Brien"), "Ayşe-Nur O'Brien");
});

test("long, linked or multi-line names are rejected", () => {
  assert.equal(normalizeDisplayName("x".repeat(101)), null);
  assert.equal(normalizeDisplayName("Restore at https://evil.example"), null);
  assert.equal(normalizeDisplayName("visit www.evil"), null);
  assert.equal(normalizeDisplayName("go to evil.com now"), null);
  assert.equal(normalizeDisplayName("Hi\nthere"), null);
  assert.equal(normalizeDisplayName("   "), null);
  assert.equal(normalizeDisplayName(42), null);
});
