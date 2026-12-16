import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { describeMap, PageMap, pathPattern } from "./page-map";

describe("pathPattern", () => {
  it("drops the query, turns ids into :id", () => {
    assert.equal(pathPattern("https://a.app/orders/1234?x=1#y"), "/orders/:id");
    assert.equal(
      pathPattern("https://a.app/u/3f2b1c9e-1d2c-4b5a-9e8f-123456789abc/edit"),
      "/u/:id/edit",
    );
    assert.equal(pathPattern("https://a.app/"), "/");
    assert.equal(pathPattern("https://a.app/cart"), "/cart");
  });
});

describe("PageMap", () => {
  it("merges views of the same page, doesn't take content text", () => {
    const map = new PageMap();
    const v1 = `URL: https://shop.app/cart?step=1\nTitle: Cart · Shop\n\n- heading "Your cart" [level=1]\n- paragraph: Total: $54.50\n- textbox "Coupon code"\n- button "Apply"`;
    const v2 = `URL: https://shop.app/cart\nTitle: Cart · Shop\n\n- heading "Your cart" [level=1]\n- button "Apply"\n- link "Go to checkout"\n- heading "Small print" [level=4]`;
    map.add(v1);
    map.add(v2);
    map.add(`URL: https://shop.app/orders/42\nTitle: Order\n\n- heading "Order 42" [level=1]`);
    const pages = map.list();
    assert.equal(pages.length, 2);
    const cart = pages.find((p) => p.path === "/cart")!;
    assert.deepEqual(cart.headings, ["Your cart"]);
    assert.deepEqual(cart.buttons, ["Apply"]);
    assert.deepEqual(cart.fields, ["Coupon code"]);
    assert.deepEqual(cart.links, ["Go to checkout"]);
    assert.ok(!JSON.stringify(pages).includes("54.50"));
    assert.ok(pages.some((p) => p.path === "/orders/:id"));
  });

  it("describeMap produces a short, bounded list", () => {
    const text = describeMap([
      {
        path: "/cart",
        title: "Cart",
        headings: [],
        buttons: ["Apply"],
        fields: ["Coupon code"],
        links: [],
      },
      {
        path: "/checkout",
        title: "Checkout",
        headings: [],
        buttons: ["Place order"],
        fields: ["Email"],
        links: [],
      },
    ]);
    assert.equal(
      text,
      "- /cart — Cart; fields: Coupon code; buttons: Apply\n- /checkout — Checkout; fields: Email; buttons: Place order",
    );
    assert.ok(
      describeMap(
        Array.from({ length: 100 }, (_, i) => ({
          path: `/p${i}`,
          title: "x".repeat(40),
          headings: [],
          buttons: [],
          fields: [],
          links: [],
        })),
        300,
      ).length <= 300,
    );
  });
});
