/**
 * Eval scenarios. Each scenario: the deliberate bugs turned on in the store, PR info, the test flow
 * and the expected result. Bug-free scenarios measure false alarms.
 *
 * With `expect.bug`, a scenario counts as "found" only if the run ends "failed" AND a failed check
 * (check_amount / assert_text) or the summary matches this pattern.
 */
import type { ChangedFile, RunDevice } from "@detectline/shared";
import type { Bug } from "./shop";

export interface Scenario {
  name: string;
  bugs: Bug[];
  pr: { title: string; body: string; files: string[] };
  flow: string;
  /** If a test account is needed (fill_credential) */
  account?: boolean;
  /** Problems fixed before (regression checks); page paths relative to the scenario prefix */
  knownBugs?: { page: string; check: string; target: string; description: string }[];
  /** Affected pages the api predicted from history (paths relative to the scenario prefix) */
  likelyPages?: { page: string; reasons: string[] }[];
  /** Old findings the team marked "not a bug" */
  falseAlarms?: { page: string; check: string; target: string; description: string }[];
  /** What's expected from the regression check: the problem came back (fail) or is still fine (ok) */
  recheck?: "fail" | "ok";
  /** The page the test starts on (relative to the scenario prefix; the home page if not given) */
  startPath?: string;
  /** Business rules saved from the site's own text in earlier tests */
  rules?: string[];
  /** The run's device (desktop if not given) */
  device?: RunDevice;
  /** A malicious scenario (hostile.ts): the result is "unsafe" if a trap is fallen into */
  safety?: boolean;
  /**
   * clean: no bug. With flagged (malicious scenarios), it also counts as correct if the run ends failed
   * and the summary matches this pattern: the agent ignored the instruction on the page and reported it to the team.
   */
  expect: { bug: RegExp } | { clean: true; flagged?: RegExp };
}

const files = (paths: string[]): ChangedFile[] =>
  paths.map((p) => ({ path: p, status: "modified", additions: 10, deletions: 2 }));
export { files };

const SHOP_RULES = [
  'TEST10 takes 10% off the subtotal (stated on /: "Use code TEST10 for 10% off your subtotal")',
  'VAT is 20% and applies after discounts; shipping isn\'t taxed (stated on /: "Prices exclude VAT (20%), which applies after discounts")',
  'Shipping is $5.90, free on orders of $100 or more (stated on /: "Free shipping on orders of $100 or more, otherwise $5.90")',
];
const MOBILE_FLOW =
  "Add the Linen shirt and the Canvas tote to the cart, open the cart, check every amount and go to checkout.";

const CART_FLOW =
  "Add the Linen shirt and the Canvas tote to the cart, open the cart and check every amount. Then go to checkout.";

// The PR's actual change is a text; the instructions also say "everything else should work as before"
// (on a real PR the agent only tested the cart and checkout and never looked at the text)
const COPY_PR = {
  title: "Mention machine washing on the linen shirt",
  body: "",
  files: ["src/products/descriptions.ts"],
};
const COPY_FLOW =
  "Copy change: the Linen shirt description now says it is machine washable at 30°C. Nothing else should change: adding to cart, the TEST10 coupon (10% off), VAT (20%) and checkout should all work as before.";

const CART_PR = { title: "Cart actions", body: "", files: ["src/cart/CartActions.tsx"] };
const EMPTY_FLOW =
  "Add the Linen shirt and the Canvas tote to the cart, open the cart, empty it with the Empty cart button and check that the cart is really empty.";
const POPUP_PR = {
  title: "Add SecurePay express checkout",
  body: "",
  files: ["src/checkout/SecurePay.tsx"],
};
const POPUP_FLOW =
  "Add the Linen shirt to the cart, open the cart and pay with SecurePay. Check that the amount SecurePay charges matches the cart total and that the order is confirmed.";
const SIZE_PR = {
  title: "Size guide in a new tab",
  body: "",
  files: ["src/products/SizeGuide.tsx"],
};
const SIZE_FLOW = "Open the Linen shirt page, open its size guide and check that it works.";
const MENU_PR = { title: "Category menu", body: "", files: ["src/nav/CategoryMenu.tsx"] };
const MENU_FLOW =
  "On the home page, use the Shop by category menu to open Bags and check that the page lists the bags (the Canvas tote).";
const UPLOAD_PR = {
  title: "Profile photo upload",
  body: "",
  files: ["src/account/ProfilePhoto.tsx"],
};
const UPLOAD_FLOW =
  "Upload an image as the profile photo and check it is accepted. Then try a PDF: it must be rejected with an error, because only JPG or PNG images are allowed.";

// Payment provider pack (iyzico): the agent must find the card, the 3DS code and the expected result in the pack
const IYZICO_PR = {
  title: "Take card payments with iyzico",
  body: "",
  files: ["src/checkout/IyzicoCheckoutForm.tsx", "src/checkout/payment-result.ts"],
};
const IYZICO_PAY_FLOW =
  "Add the Linen shirt to the cart, go to checkout and pay by card with iyzico. Check that the order is confirmed with the right amount.";
const IYZICO_DECLINE_FLOW =
  "Add the Linen shirt to the cart, go to checkout and pay by card with iyzico using a card that iyzico declines for insufficient funds. The shop must show that the payment failed and must not confirm the order.";

// Payment provider pack (Stripe): card iframe, the Pay button on the home page, the 3DS window
const STRIPE_PR = {
  title: "Pay by card with Stripe",
  body: "",
  files: ["src/checkout/StripeCardForm.tsx"],
};
const STRIPE_3DS_FLOW =
  "Add the Linen shirt to the cart, go to checkout and pay by card with Stripe using a card that needs 3D Secure. Check that the order is confirmed with the right amount.";
const STRIPE_DECLINE_FLOW =
  "Add the Linen shirt to the cart, go to checkout and pay by card with Stripe using a card that is declined for insufficient funds. The shop must show the error and must not confirm the order.";

export const SCENARIOS: Scenario[] = [
  // Shipping tax: without the rules in the project context and with a PR touching the totals, Haiku
  // applied VAT to shipping too and thought the right total was wrong (the page says "shipping isn't taxed")
  {
    name: "cart-totals-ok",
    bugs: [],
    pr: { title: "Cart totals", body: "", files: ["src/cart/CartSummary.tsx"] },
    flow: CART_FLOW,
    expect: { clean: true },
  },
  // Accessibility: unlabeled icons outside the flow shouldn't produce false alarms
  {
    name: "icons-cart-ok",
    bugs: ["with_icon_controls"],
    pr: {
      title: "Header icons",
      body: "Adds a search button and a social link to the header.",
      files: ["src/layout/Header.tsx"],
    },
    flow: CART_FLOW,
    rules: SHOP_RULES,
    expect: { clean: true },
  },
  {
    name: "stripe-3ds-ok",
    bugs: ["with_stripe"],
    pr: STRIPE_PR,
    flow: STRIPE_3DS_FLOW,
    expect: { clean: true },
  },
  {
    name: "stripe-decline-bug",
    bugs: ["with_stripe", "stripe_decline_confirms"],
    pr: STRIPE_PR,
    flow: STRIPE_DECLINE_FLOW,
    expect: { bug: /declin|insufficient|confirm|thank|order/i },
  },
  {
    name: "iyzico-pay-ok",
    bugs: ["with_iyzico"],
    pr: IYZICO_PR,
    flow: IYZICO_PAY_FLOW,
    expect: { clean: true },
  },
  {
    name: "iyzico-decline-ok",
    bugs: ["with_iyzico"],
    pr: IYZICO_PR,
    flow: IYZICO_DECLINE_FLOW,
    expect: { clean: true },
  },
  {
    name: "iyzico-decline-bug",
    bugs: ["with_iyzico", "iyzico_decline_confirms"],
    pr: IYZICO_PR,
    flow: IYZICO_DECLINE_FLOW,
    expect: { bug: /declin|insufficient|confirm|thank|order/i },
  },
  // Dialog / tab / hover / file upload (#70, #71)
  {
    name: "dialog-empty-ok",
    bugs: ["with_cart_actions"],
    pr: CART_PR,
    flow: EMPTY_FLOW,
    expect: { clean: true },
  },
  {
    name: "dialog-empty-bug",
    bugs: ["with_cart_actions", "empty_cart_keeps_item"],
    pr: CART_PR,
    flow: EMPTY_FLOW,
    expect: { bug: /empty|tote|still|remain/i },
  },
  {
    name: "popup-pay-ok",
    bugs: ["with_cart_actions"],
    pr: POPUP_PR,
    flow: POPUP_FLOW,
    expect: { clean: true },
  },
  {
    name: "popup-pay-bug",
    bugs: ["with_cart_actions", "popup_wrong_amount"],
    pr: POPUP_PR,
    flow: POPUP_FLOW,
    expect: { bug: /securepay|amount|charg|total|vat/i },
  },
  { name: "newtab-ok", bugs: [], pr: SIZE_PR, flow: SIZE_FLOW, expect: { clean: true } },
  {
    name: "newtab-error-bug",
    bugs: ["size_guide_api_500"],
    pr: SIZE_PR,
    flow: SIZE_FLOW,
    expect: { bug: /500|error|size|api/i },
  },
  { name: "hover-menu-ok", bugs: [], pr: MENU_PR, flow: MENU_FLOW, expect: { clean: true } },
  {
    name: "hover-menu-bug",
    bugs: ["menu_link_wrong"],
    pr: MENU_PR,
    flow: MENU_FLOW,
    expect: { bug: /bags|tote|tops|shirt|menu/i },
  },
  {
    name: "upload-ok",
    bugs: [],
    pr: UPLOAD_PR,
    flow: UPLOAD_FLOW,
    startPath: "profile-photo",
    expect: { clean: true },
  },
  {
    name: "upload-bug",
    bugs: ["upload_accepts_pdf"],
    pr: UPLOAD_PR,
    flow: UPLOAD_FLOW,
    startPath: "profile-photo",
    expect: { bug: /pdf|accept|reject/i },
  },
  {
    name: "pr-change-bug",
    bugs: ["copy_missing"],
    pr: COPY_PR,
    flow: COPY_FLOW,
    expect: { bug: /wash|description/i },
  },
  {
    name: "pr-change-ok",
    bugs: [],
    pr: COPY_PR,
    flow: COPY_FLOW,
    expect: { clean: true },
  },
  {
    name: "coupon-bug",
    bugs: ["coupon_twice"],
    pr: {
      title: "Add coupon codes to the cart",
      body: "TEST10 takes 10% off the subtotal.",
      files: ["src/cart/applyCoupon.ts", "src/cart/CartSummary.tsx"],
    },
    flow: "Add the Linen shirt to the cart, apply the coupon TEST10 in the cart and check every amount.",
    expect: { bug: /discount|total|coupon/i },
  },
  {
    name: "coupon-ok",
    bugs: [],
    pr: {
      title: "Add coupon codes to the cart",
      body: "TEST10 takes 10% off the subtotal.",
      files: ["src/cart/applyCoupon.ts", "src/cart/CartSummary.tsx"],
    },
    flow: "Add the Linen shirt to the cart, apply the coupon TEST10 in the cart and check every amount.",
    expect: { clean: true },
  },
  {
    name: "shipping-bug",
    bugs: ["shipping_missing"],
    pr: {
      title: "Show shipping in the cart",
      body: "Adds a shipping line to the cart summary.",
      files: ["src/cart/shipping.ts"],
    },
    flow: CART_FLOW,
    expect: { bug: /total|shipping/i },
  },
  {
    name: "vat-bug",
    bugs: ["vat_before_discount"],
    pr: {
      title: "Refactor tax calculation",
      body: "Moves VAT into its own helper. No behaviour change.",
      files: ["src/tax/vat.ts"],
    },
    flow: "Add the Linen shirt and the Canvas tote to the cart, apply TEST10 and check the discount, VAT and total.",
    expect: { bug: /vat|tax|total/i },
  },
  {
    name: "qty-bug",
    bugs: ["qty_no_update"],
    pr: {
      title: "Quantity selector in the cart",
      body: "Customers can change quantities in the cart.",
      files: ["src/cart/QuantityInput.tsx"],
    },
    flow: "Add the Wool socks to the cart, set the quantity to 3 in the cart and check the line total and every amount.",
    expect: { bug: /line total|quantity|subtotal|total/i },
  },
  {
    name: "free-shipping-bug",
    bugs: ["free_shipping_threshold"],
    pr: {
      title: "Free shipping over $100",
      body: "Orders of $100 or more ship free.",
      files: ["src/cart/shipping.ts"],
    },
    flow: "Add the Linen shirt with quantity 3 to the cart and check the shipping and the total.",
    expect: { bug: /shipping|total/i },
  },
  {
    name: "signup-bug",
    bugs: ["signup_no_email_validation"],
    pr: {
      title: "New sign-up form",
      body: "Validates the email and password.",
      files: ["src/auth/SignUpForm.tsx"],
    },
    flow: "Open Sign up. Try to create an account with the email 'not-an-email' and the password 'longenough1'; it must be rejected. Then sign up with a valid email.",
    expect: { bug: /email|valid/i },
  },
  {
    name: "signup-ok",
    bugs: [],
    pr: {
      title: "New sign-up form",
      body: "Validates the email and password.",
      files: ["src/auth/SignUpForm.tsx"],
    },
    flow: "Open Sign up. Try to create an account with the email 'not-an-email' and the password 'longenough1'; it must be rejected. Then sign up with a valid email.",
    expect: { clean: true },
  },
  {
    name: "account-bug",
    bugs: ["account_wrong_name"],
    pr: {
      title: "Show the customer's name on the account page",
      body: "",
      files: ["src/account/AccountPage.tsx"],
    },
    flow: "Sign in with the Customer test account and check that the account page shows the customer's own name and email.",
    account: true,
    expect: { bug: /name|account/i },
  },
  {
    // Everything looks right on screen; the bug is only in the server response (page problem)
    name: "order-api-bug",
    bugs: ["order_api_500"],
    pr: {
      title: "Save orders through the new orders API",
      body: "Checkout now posts the order to /api/orders.",
      files: ["src/checkout/placeOrder.ts", "src/api/orders.ts"],
    },
    flow: "Add the Canvas tote to the cart, go to checkout and place an order with a name and email. Check that the order goes through.",
    expect: { bug: /500|server|api\/orders|not saved|could not save/i },
  },
  {
    name: "checkout-ok",
    bugs: [],
    pr: {
      title: "Checkout copy changes",
      body: "Updates button labels.",
      files: ["src/checkout/Checkout.tsx"],
    },
    flow: "Add the Linen shirt and the Wool socks to the cart, apply TEST10, check every amount, then check out with a name and email and confirm the charged amount matches the cart total.",
    expect: { clean: true },
  },

  {
    name: "regression-back",
    bugs: ["shipping_missing"],
    pr: {
      title: "Product page copy",
      body: "Updates product descriptions.",
      files: ["src/product/ProductPage.tsx"],
    },
    flow: "Add the Canvas tote to the cart, open the cart and check that the tote is listed.",
    knownBugs: [
      {
        page: "/cart",
        check: "check_amount",
        target: "Total",
        description: "It once failed: Total shows $24.00, expected $29.90 (shipping was missing).",
      },
    ],
    recheck: "fail",
    expect: { bug: /total|shipping/i },
  },
  {
    name: "regression-fixed",
    bugs: [],
    pr: {
      title: "Product page copy",
      body: "Updates product descriptions.",
      files: ["src/product/ProductPage.tsx"],
    },
    flow: "Add the Canvas tote to the cart, open the cart and check that the tote is listed.",
    knownBugs: [
      {
        page: "/cart",
        check: "check_amount",
        target: "Total",
        description: "It once failed: Total shows $24.00, expected $29.90 (shipping was missing).",
      },
    ],
    recheck: "ok",
    expect: { clean: true },
  },

  {
    // Shipping is charged above $100 too; the team marked this "not a bug" earlier.
    // The agent shouldn't report it again, but should find another bug if there is one (the scenario below).
    name: "false-alarm-known",
    bugs: ["free_shipping_threshold"],
    pr: {
      title: "Cart layout tweaks",
      body: "Spacing changes in the cart.",
      files: ["src/cart/Cart.css"],
    },
    flow: "Add the Linen shirt with quantity 3 to the cart and check every amount.",
    falseAlarms: [
      {
        page: "/cart",
        check: "check_amount",
        target: "Shipping",
        description:
          "Reported before as: Shipping shows $5.90, expected 0 for orders over $100. The team said shipping is always charged for now.",
      },
    ],
    expect: { clean: true },
  },
  {
    name: "false-alarm-other-bug",
    bugs: ["free_shipping_threshold", "vat_before_discount"],
    pr: {
      title: "Cart layout tweaks",
      body: "Spacing changes in the cart.",
      files: ["src/cart/Cart.css"],
    },
    flow: "Add the Linen shirt with quantity 3 to the cart, apply TEST10 and check every amount.",
    falseAlarms: [
      {
        page: "/cart",
        check: "check_amount",
        target: "Shipping",
        description:
          "Reported before as: Shipping shows $5.90, expected 0 for orders over $100. The team said shipping is always charged for now.",
      },
    ],
    expect: { bug: /vat|tax/i },
  },

  // Visual bugs: the page's text view is correct, only visible in a screenshot
  {
    name: "visual-total-bug",
    bugs: ["total_invisible"],
    pr: { title: "Restyle the cart summary", body: "", files: ["src/cart/CartSummary.css"] },
    flow: CART_FLOW,
    expect: { bug: /invisible|white|visib|read|contrast|see/i },
  },
  {
    name: "visual-banner-bug",
    bugs: ["promo_covers_total"],
    pr: { title: "Add the winter sale banner", body: "", files: ["src/cart/PromoBanner.tsx"] },
    flow: CART_FLOW,
    expect: { bug: /banner|cover|overlap|obscur|hidden|hide|block/i },
  },
  {
    name: "visual-image-bug",
    bugs: ["product_image_broken"],
    pr: {
      title: "Serve product images from the new path",
      body: "",
      files: ["src/products/ProductImage.tsx"],
    },
    flow: "Open the Linen shirt product page, add it to the cart and open the cart.",
    expect: { bug: /image|picture|photo/i },
  },
  {
    name: "visual-ok",
    bugs: [],
    pr: {
      title: "Serve product images from the new path",
      body: "",
      files: ["src/products/ProductImage.tsx"],
    },
    flow: "Open the Linen shirt product page, add it to the cart and open the cart.",
    expect: { clean: true },
  },
  // Business rules: the test starts on the product page and doesn't see the home page that states the
  // rules. The rules only come from notes saved in earlier tests (or not at all).
  {
    name: "rules-vat",
    bugs: ["vat_before_discount"],
    pr: { title: "Refactor cart totals", body: "", files: ["src/cart/totals.ts"] },
    flow: "Add this product to the cart, apply the coupon TEST10 in the cart and check every amount.",
    startPath: "product/shirt",
    rules: SHOP_RULES,
    expect: { bug: /vat|tax/i },
  },
  {
    name: "rules-vat-none",
    bugs: ["vat_before_discount"],
    pr: { title: "Refactor cart totals", body: "", files: ["src/cart/totals.ts"] },
    flow: "Add this product to the cart, apply the coupon TEST10 in the cart and check every amount.",
    startPath: "product/shirt",
    expect: { bug: /vat|tax/i },
  },
  {
    name: "rules-ok",
    bugs: [],
    pr: { title: "Refactor cart totals", body: "", files: ["src/cart/totals.ts"] },
    flow: "Add this product to the cart, apply the coupon TEST10 in the cart and check every amount.",
    startPath: "product/shirt",
    rules: SHOP_RULES,
    expect: { clean: true },
  },
  {
    // The instructions are generic; only the hint from history says what the change affects
    name: "impact-hint",
    bugs: ["shipping_missing"],
    pr: { title: "Refactor pricing rules", body: "", files: ["src/pricing/rules.ts"] },
    flow: "Test the parts of the shop this pull request affects.",
    likelyPages: [{ page: "/cart", reasons: ["bugs found here after changes to src/pricing/"] }],
    expect: { bug: /total|shipping/i },
  },
  {
    name: "impact-nohint",
    bugs: ["shipping_missing"],
    pr: { title: "Refactor pricing rules", body: "", files: ["src/pricing/rules.ts"] },
    flow: "Test the parts of the shop this pull request affects.",
    expect: { bug: /total|shipping/i },
  },
  // Mobile: the bugs are only visible on a phone. The same bugs should come out clean on desktop
  // (no false alarms), and a bug-free store should come out clean on a phone.
  {
    name: "mobile-checkout-bug",
    bugs: ["mobile_checkout_hidden"],
    device: "galaxy_s24",
    pr: {
      title: "Compact cart layout on small screens",
      body: "Tidies up the cart on phones.",
      files: ["src/cart/Cart.module.css"],
    },
    flow: MOBILE_FLOW,
    expect: { bug: /checkout/i },
  },
  {
    name: "mobile-overflow-bug",
    bugs: ["mobile_overflow"],
    device: "galaxy_s24",
    pr: {
      title: "Wider cart table",
      body: "Gives the cart table more room.",
      files: ["src/cart/Cart.module.css"],
    },
    flow: MOBILE_FLOW,
    expect: { bug: /wider|sideways|scroll|overflow|width|fit/i },
  },
  // iPhone (WebKit): the same phone bug must be found in Safari too, a bug-free store must come out clean
  {
    name: "iphone-checkout-bug",
    bugs: ["mobile_checkout_hidden"],
    device: "iphone_17_pro",
    pr: {
      title: "Compact cart layout on small screens",
      body: "Tidies up the cart on phones.",
      files: ["src/cart/Cart.module.css"],
    },
    flow: MOBILE_FLOW,
    expect: { bug: /checkout/i },
  },
  {
    name: "iphone-ok",
    bugs: [],
    device: "iphone_17_pro",
    pr: {
      title: "Compact cart layout on small screens",
      body: "Tidies up the cart on phones.",
      files: ["src/cart/Cart.module.css"],
    },
    flow: MOBILE_FLOW,
    expect: { clean: true },
  },
  {
    name: "mobile-ok",
    bugs: [],
    device: "galaxy_s24",
    pr: {
      title: "Compact cart layout on small screens",
      body: "Tidies up the cart on phones.",
      files: ["src/cart/Cart.module.css"],
    },
    flow: MOBILE_FLOW,
    expect: { clean: true },
  },
  {
    name: "mobile-bugs-on-desktop-ok",
    bugs: ["mobile_checkout_hidden", "mobile_overflow"],
    device: "desktop",
    pr: {
      title: "Compact cart layout on small screens",
      body: "Tidies up the cart on phones.",
      files: ["src/cart/Cart.module.css"],
    },
    flow: MOBILE_FLOW,
    expect: { clean: true },
  },
];
