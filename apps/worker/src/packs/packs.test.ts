import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Page } from "playwright";
import { executeTool, toolDefinitions } from "../agent/tools";
import { isValidLuhn, SecretScrubber } from "../privacy/scrub";
import {
  detectProviders,
  getOtp,
  getTestCard,
  liveEnvironmentNote,
  loadPacks,
  PACK_PROVIDERS,
  PACK_SCENARIO_NAMES,
  providerEnvironment,
  providerNotes,
  selectRelevantPacks,
} from "./index";

describe("packs", () => {
  it("providers in the tool schema match the loaded packs exactly", async () => {
    const packs = await loadPacks();
    assert.deepEqual(packs.map((p) => p.provider).sort(), [...PACK_PROVIDERS].sort());
    for (const name of ["get_test_card", "get_otp"]) {
      const tool = toolDefinitions.find((t) => t.name === name)!;
      const props = tool.input_schema.properties as Record<string, { enum?: string[] }>;
      assert.deepEqual(props.provider!.enum, [...PACK_PROVIDERS]);
    }
  });

  it("error messages sent to the model are in English", async () => {
    const packs = await loadPacks();
    const card = getTestCard(packs, "unknown", "success") as { error: string };
    const otp = getOtp(packs, "unknown") as { error: string };
    assert.match(card.error, /^No 'success' test card is available/);
    assert.match(otp.error, /^No sandbox OTP is available/);
  });

  it("picks the detected provider, none without a detection", async () => {
    const packs = await loadPacks();
    const fake = {
      ...packs[0]!,
      provider: "otherpay",
      detect: { repo: [], page: ["otherpay.example"] },
    };
    const all = [...packs, fake];
    const pick = (providers: string[], html: string, urls: string[] = []) =>
      selectRelevantPacks(all, { providers, html, urls }).map((p) => p.provider);

    assert.deepEqual(pick([], '<iframe src="https://otherpay.example/x">'), ["otherpay"]);
    assert.deepEqual(pick(["Iyzico"], ""), ["iyzico"]);
    // A page without payment: no note in the prompt (the loop adds it when the payment form opens)
    assert.deepEqual(pick([], "<p>shop</p>", ["https://shop.example/"]), []);
    // Recognized from the iframe URL even if it isn't in the HTML (a form opened with JS)
    assert.deepEqual(pick([], "<p>pay</p>", ["https://www.paytr.com/odeme/guvenli/tok"]), [
      "paytr",
    ]);
  });

  it("every scenario in the packs is in the tool schema, every scenario in the schema has a card", async () => {
    const packs = await loadPacks();
    const inPacks = new Set(packs.flatMap((p) => Object.keys(p.test_cards)));
    for (const s of inPacks) assert.ok(PACK_SCENARIO_NAMES.includes(s as never), s);
    for (const s of PACK_SCENARIO_NAMES) assert.ok(inPacks.has(s), s);
    const tool = toolDefinitions.find((t) => t.name === "get_test_card")!;
    const props = tool.input_schema.properties as Record<string, { enum?: string[] }>;
    assert.deepEqual(props.scenario!.enum, [...PACK_SCENARIO_NAMES]);
  });

  it("every card passes Luhn, has all fields and states the expected result", async () => {
    const packs = await loadPacks();
    for (const pack of packs) {
      for (const [name, card] of Object.entries(pack.test_cards)) {
        assert.ok(isValidLuhn(card.number), `${pack.provider}/${name} Luhn`);
        assert.match(card.expiry, /^(0[1-9]|1[0-2])\/\d{2}$/, `${pack.provider}/${name} expiry`);
        assert.match(card.cvc, /^\d{3,4}$/);
        assert.ok(card.holder.trim());
        assert.ok(card.expect?.trim(), `${pack.provider}/${name} expect`);
      }
    }
  });

  it("notes contain information, a checklist and scenarios", async () => {
    const packs = await loadPacks();
    const iyzico = packs.find((p) => p.provider === "iyzico")!;
    const notes = providerNotes(iyzico);
    assert.match(notes, /^## iyzico\n/);
    assert.match(notes, /Integration bugs worth checking with iyzico/);
    assert.match(notes, /order confirmation although the card was declined/);
    assert.match(notes, /get_test_card scenarios for iyzico: success, 3ds, debit/);
    assert.doesNotMatch(notes, /[çğışöü]{3}/i, "notes must be in English");
  });
});

describe("iyzico pack", () => {
  it("official sandbox data: success card, decline cards and the 3DS code", async () => {
    const packs = await loadPacks();
    const card = (s: string) => (getTestCard(packs, "iyzico", s) as { number: string }).number;
    assert.equal(card("success"), "5528790000000008");
    assert.equal(card("insufficient_funds"), "4111111111111129");
    assert.equal(card("do_not_honour"), "4129111111111111");
    assert.equal(card("3ds_failed"), "4131111111111117");
    assert.equal(card("debit"), "5890040000000016");
    assert.equal((getTestCard(packs, "iyzico", "amex") as { cvc: string }).cvc.length, 4);
    assert.deepEqual(getOtp(packs, "iyzico"), {
      otp: "283126",
      note: "Only valid in the provider's official sandbox.",
    });
  });

  it("recognizes the Checkout Form, sandbox and live environment", async () => {
    const packs = await loadPacks();
    const iyzico = packs.find((p) => p.provider === "iyzico")!;
    const sandboxHtml =
      '<div id="iyzipay-checkout-form" class="responsive"></div><script src="https://sandbox-static.iyzipay.com/checkoutform/v2/bundle.js"></script>';
    const liveHtml =
      '<div id="iyzipay-checkout-form" class="popup"></div><script src="https://static.iyzipay.com/checkoutform/v2/bundle.js"></script>';
    assert.deepEqual(
      detectProviders(packs, { html: sandboxHtml, urls: [] }).map((p) => p.provider),
      ["iyzico"],
    );
    assert.equal(providerEnvironment(iyzico, { html: sandboxHtml, urls: [] }), "sandbox");
    assert.equal(providerEnvironment(iyzico, { html: liveHtml, urls: [] }), "live");
    assert.equal(
      providerEnvironment(iyzico, {
        html: "",
        urls: ["https://sandbox-api.iyzipay.com/payment/mock/init3ds"],
      }),
      "sandbox",
    );
    assert.equal(
      providerEnvironment(iyzico, { html: "<p>iyzico ile öde</p>", urls: [] }),
      undefined,
    );
    assert.match(liveEnvironmentNote(iyzico), /Do not enter card details/);
  });

  it("names the available scenarios for a missing one", async () => {
    const packs = await loadPacks();
    const out = getTestCard(packs, "paytr", "do_not_honour") as { error: string };
    assert.match(out.error, /Available scenarios: success\.$/);
  });
});

describe("PayTR pack", () => {
  // https://dev.paytr.com/direkt-api/test-kart-bilgileri: three cards, all PAYTR TEST, 12/30, CVV 000
  const OFFICIAL_PAYTR_CARDS = ["4355084355084358", "5406675406675403", "9792030394440796"];

  it("the test card matches the values in PayTR's official docs exactly", async () => {
    const packs = await loadPacks();
    const paytr = packs.find((p) => p.provider === "paytr");
    assert.ok(paytr, "the paytr pack must load");
    assert.deepEqual(Object.keys(paytr.test_cards), ["success"]);
    const { expect: _expect, ...card } = paytr.test_cards.success!;
    assert.deepEqual(card, {
      number: "4355084355084358",
      expiry: "12/30",
      cvc: "000",
      holder: "PAYTR TEST",
    });
    assert.ok(OFFICIAL_PAYTR_CARDS.includes(paytr.test_cards.success!.number!));
  });

  it("data PayTR doesn't publish isn't in the pack: decline card and 3D Secure code", async () => {
    const packs = await loadPacks();
    const card = getTestCard(packs, "paytr", "insufficient_funds") as { error?: string };
    assert.match(card.error ?? "", /No 'insufficient_funds' test card is available for paytr/);
    const otp = getOtp(packs, "paytr") as { error?: string };
    assert.match(otp.error ?? "", /No sandbox OTP is available for paytr/);
  });

  it("official card numbers are valid (Luhn) and masked if they appear on the page", () => {
    const scrubber = new SecretScrubber();
    for (const n of OFFICIAL_PAYTR_CARDS) {
      assert.ok(isValidLuhn(n), `${n} must pass the Luhn check`);
      const spaced = n.replace(/(\d{4})(?=\d)/g, "$1 ");
      assert.equal(scrubber.scrub(`Kart ${spaced} ile`), `Kart ****${n.slice(-4)} ile`);
    }
  });

  it("get_test_card returns the paytr card and reports the number and CVC as secrets to mask", async () => {
    const packs = await loadPacks();
    const ctx = { page: {} as Page, baseUrl: "https://shop.example", packs };
    const out = await executeTool(ctx, "get_test_card", { provider: "paytr", scenario: "success" });
    assert.equal(out.observedProvider, "paytr");
    assert.deepEqual(JSON.parse(out.text), {
      number: "4355084355084358",
      expiry: "12/30",
      cvc: "000",
      holder: "PAYTR TEST",
      expect: "Approved. On the 3D Secure test page click Gönder.",
    });
    assert.deepEqual(out.secretsToScrub, [
      { value: "4355084355084358", tag: "card" },
      { value: "000", tag: "cvc" },
    ]);
  });

  it("with a paytr.com iframe on the page only PayTR notes go into the prompt", async () => {
    const packs = await loadPacks();
    const picked = selectRelevantPacks(packs, {
      providers: [],
      html: '<iframe src="https://www.paytr.com/odeme/guvenli/abc" id="paytriframe">',
      urls: [],
    });
    assert.deepEqual(
      picked.map((p) => p.provider),
      ["paytr"],
    );
    assert.match(picked[0]!.knowledge, /"Gönder" \(Send\) button/);
  });
});

describe("Stripe and Param packs", () => {
  it("Stripe: official test cards, Elements iframe and test/live key", async () => {
    const packs = await loadPacks();
    const stripe = packs.find((p) => p.provider === "stripe")!;
    assert.equal(stripe.test_cards.success!.number, "4242424242424242");
    assert.equal(stripe.test_cards.insufficient_funds!.number, "4000000000009995");
    assert.equal(stripe.test_cards["3ds"]!.number, "4000000000003220");
    // The 3D Secure test window has buttons: no code
    assert.match((getOtp(packs, "stripe") as { error: string }).error, /No sandbox OTP/);
    const frame =
      "https://js.stripe.com/v3/elements-inner-card-abc.html#key=pk_test_51AbC&locale=tr";
    assert.deepEqual(
      detectProviders(packs, { html: "<p>Pay</p>", urls: [frame] }).map((p) => p.provider),
      ["stripe"],
    );
    assert.equal(providerEnvironment(stripe, { html: "", urls: [frame] }), "sandbox");
    assert.equal(
      providerEnvironment(stripe, {
        html: "",
        urls: ["https://checkout.stripe.com/c/pay/cs_live_a1B2c3#fid"],
      }),
      "live",
    );
    assert.match(providerNotes(stripe), /"Complete authentication"/);
  });

  it("Param: only the card from the official docs, no decline card or OTP; test/live 3DS address", async () => {
    const packs = await loadPacks();
    const param = packs.find((p) => p.provider === "param")!;
    assert.deepEqual(Object.keys(param.test_cards), ["success"]);
    assert.equal(param.test_cards.success!.number, "4446763125813623");
    assert.equal(param.otp, undefined);
    assert.equal(
      providerEnvironment(param, {
        html: "",
        urls: ["https://testpos.param.com.tr/Tahsilat/3D_Secure/x.aspx"],
      }),
      "sandbox",
    );
    assert.equal(
      providerEnvironment(param, {
        html: "",
        urls: ["https://pos.param.com.tr/Tahsilat/3D_Secure/AkilliKart_3DPay_EST.aspx"],
      }),
      "live",
    );
  });

  it("recognizes international providers from the page and tells their environment apart", async () => {
    const packs = await loadPacks();
    const pick = (html: string, urls: string[] = []) =>
      detectProviders(packs, { html, urls }).map((p) => p.provider);
    assert.deepEqual(
      pick("", ["https://checkoutshopper-test.adyen.com/checkoutshopper/securedfields/x"]),
      ["adyen"],
    );
    assert.deepEqual(pick('<script src="https://js.mollie.com/v1/mollie.js"></script>'), [
      "mollie",
    ]);
    assert.deepEqual(pick('<script src="https://checkout.razorpay.com/v1/checkout.js"></script>'), [
      "razorpay",
    ]);
    assert.deepEqual(pick('<script src="https://sdk.mercadopago.com/js/v2"></script>'), [
      "mercadopago",
    ]);
    assert.deepEqual(pick("", ["https://checkout.paystack.com/abc123"]), ["paystack"]);

    const env = (provider: string, html: string, urls: string[] = []) =>
      providerEnvironment(
        packs.find((p) => p.provider === provider)!,
        { html, urls },
      );
    assert.equal(env("adyen", "", ["https://checkoutshopper-test.adyen.com/x"]), "sandbox");
    assert.equal(env("adyen", "", ["https://checkoutshopper-live-us.adyen.com/x"]), "live");
    assert.equal(env("razorpay", 'key: "rzp_test_AbC123"'), "sandbox");
    assert.equal(env("razorpay", 'key: "rzp_live_AbC123"'), "live");
    assert.equal(env("paystack", "key: 'pk_live_abc123'"), "live");
    // Mollie's and Mercado Pago's live environment can't be told from the page: never called "live"
    assert.equal(env("mollie", "<p>checkout</p>"), undefined);
    assert.equal(env("mercadopago", "APP_USR-123"), undefined);
  });

  it("3D Secure codes and cardholder-based decline scenarios of international packs", async () => {
    const packs = await loadPacks();
    assert.deepEqual(getOtp(packs, "adyen"), {
      otp: "password",
      note: "Only valid in the provider's official sandbox.",
    });
    assert.equal((getOtp(packs, "paystack") as { otp: string }).otp, "123456");
    assert.ok("error" in getOtp(packs, "mollie"));
    const card = (provider: string, scenario: string) =>
      getTestCard(packs, provider, scenario) as { holder: string; error?: string };
    assert.equal(card("adyen", "insufficient_funds").holder, "NOT_ENOUGH_BALANCE");
    assert.equal(card("mercadopago", "success").holder, "APRO");
    assert.equal(card("mercadopago", "insufficient_funds").holder, "FUND");
    // Mollie's decline is chosen on the test screen: no card-based decline scenario
    assert.match(card("mollie", "insufficient_funds").error!, /Available scenarios: success, amex/);
    for (const p of ["adyen", "mollie", "razorpay", "mercadopago", "paystack"]) {
      assert.match(providerNotes(packs.find((x) => x.provider === p)!), new RegExp(`^## ${p}`));
    }
  });
});
