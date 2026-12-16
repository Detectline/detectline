import assert from "node:assert/strict";
import { test } from "node:test";
import { linkKeys, scoreImpact, suspectFiles, tokens } from "./impact-score";

test("tokens: splits camelCase and folders, drops meaningless segments", () => {
  assert.deepEqual(tokens("src/cart/applyCoupon.tsx"), ["cart", "apply", "coupon"]);
  assert.deepEqual(tokens("/orders/:id"), ["order"]);
  assert.deepEqual(tokens("apps/web/components/CheckoutForm.tsx"), ["checkout", "form"]);
});

test("linkKeys: file (2) and folder (1)", () => {
  assert.deepEqual(linkKeys("src/cart/a.ts"), [
    { key: "src/cart/a.ts", weight: 2 },
    { key: "src/cart/", weight: 1 },
  ]);
});

test("scoreImpact: name match and history together; the page with problems ranks first", () => {
  const pages = [
    { path: "/cart", title: "Your cart" },
    { path: "/checkout", title: "Checkout" },
    { path: "/account", title: "Your account" },
  ];
  const links = [
    { fileKey: "src/cart/", page: "/checkout", visits: 2, bugs: 1 },
    { fileKey: "src/other.ts", page: "/account", visits: 9, bugs: 0 },
  ];
  const out = scoreImpact(["src/cart/applyCoupon.ts"], pages, links);
  assert.deepEqual(
    out.map((o) => o.page),
    ["/checkout", "/cart"],
  );
  assert.match(out[0]!.reasons.join(), /bugs found here after changes to src\/cart\//);
  assert.match(out[1]!.reasons.join(), /name: cart/);
  assert.equal(scoreImpact(["README.md"], pages, links).length, 0);
});

test("suspectFiles: the file matching the failing check's text and page name ranks first", () => {
  const files = ["src/cart/applyCoupon.ts", "src/footer/Links.tsx", "README.md"];
  const out = suspectFiles(
    files,
    { page: "/checkout", title: "Checkout", target: "Coupon total" },
    [],
  );
  assert.deepEqual(out, [{ file: "src/cart/applyCoupon.ts", score: 2, why: ["name"] }]);
});

test("suspectFiles: a folder that led to problems on this page before counts too; visits alone don't", () => {
  const files = ["src/pay/total.ts", "src/nav/Menu.tsx"];
  const links = [
    { fileKey: "src/pay/", page: "/checkout", visits: 4, bugs: 2 },
    { fileKey: "src/nav/Menu.tsx", page: "/checkout", visits: 9, bugs: 0 },
  ];
  const out = suspectFiles(files, { page: "/checkout", target: "Order summary" }, links);
  assert.deepEqual(out, [{ file: "src/pay/total.ts", score: 6, why: ["history"] }]);
});

test("suspectFiles: empty if no file matches; returns at most limit", () => {
  assert.deepEqual(suspectFiles(["docs/a.md"], { page: "/cart", target: "Total" }, []), []);
  const many = ["a/cart1.ts", "b/cart.ts", "c/cart.tsx", "d/cart.js"];
  assert.equal(suspectFiles(many, { page: "/cart", target: "x" }, []).length, 3);
});
