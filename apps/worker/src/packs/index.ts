/**
 * Local packs: information about payment providers and local integrations given to the agent, test
 * cards and common integration bugs.
 */
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

export interface TestCard {
  number: string;
  expiry: string;
  cvc: string;
  holder: string;
  /** The result the provider is expected to give with this card (goes to the model with the card). */
  expect?: string;
}

export interface Pack {
  provider: string;
  detect: {
    /** Traces in repository content (the worker has no repository access; for the api side). */
    repo: string[];
    /** Traces in the page HTML (script URL, form id, logo text). */
    page: string[];
    /** Traces in the page, iframe or opened tab URL. */
    urls?: string[];
  };
  /**
   * Regular expressions to tell whether the form comes from the sandbox or the live environment (searched
   * in HTML and URLs, sandbox first). In live, test cards are declined and real cards get charged.
   */
  environment?: { sandbox: string[]; live: string[] };
  /** Information going to the prompt (English). */
  knowledge: string;
  /** Integration bugs common with this provider: for the agent to check (English). */
  checks?: string[];
  test_cards: Record<string, TestCard>;
  otp?: string;
}

/**
 * Provider name -> pack file. The `provider` options in the tool schema are generated from here, so only
 * providers that really have a file are offered to the model. To add a provider, write a YAML with its
 * official sandbox data and add it here.
 */
const PACK_FILES = {
  iyzico: "tr/iyzico.yaml",
  paytr: "tr/paytr.yaml",
  param: "tr/param.yaml",
  stripe: "global/stripe.yaml",
  adyen: "global/adyen.yaml",
  mollie: "eu/mollie.yaml",
  razorpay: "in/razorpay.yaml",
  mercadopago: "latam/mercadopago.yaml",
  paystack: "africa/paystack.yaml",
} as const satisfies Record<string, string>;

export const PACK_PROVIDERS = Object.keys(PACK_FILES) as Array<keyof typeof PACK_FILES>;

/**
 * get_test_card scenarios and the descriptions shown to the model. Every card in the packs must be here
 * (the test checks); not every provider offers all of them, and a missing scenario returns an error.
 */
export const PACK_SCENARIOS = {
  success: "approved payment with a credit card",
  "3ds": "approved payment that goes through 3D Secure",
  debit: "approved payment with a debit card (no installments)",
  foreign_card: "card issued in another country (international card)",
  amex: "American Express (4-digit CVC)",
  troy: "Troy card",
  insufficient_funds: "declined: not sufficient funds",
  do_not_honour: "declined by the bank (do not honour)",
  expired_card: "declined: expired card",
  invalid_cvc: "declined: wrong CVC",
  fraud_suspect: "declined: fraud suspected",
  lost_card: "declined: lost card",
  general_error: "declined: general bank error",
  "3ds_failed": "3D Secure fails, or the payment is declined after it",
  "3ds_init_failed": "3D Secure cannot start",
} as const satisfies Record<string, string>;

export type PackScenario = keyof typeof PACK_SCENARIOS;
export const PACK_SCENARIO_NAMES = Object.keys(PACK_SCENARIOS) as PackScenario[];

export async function loadPacks(): Promise<Pack[]> {
  return Promise.all(
    Object.values(PACK_FILES).map(async (file) => {
      const raw = await readFile(fileURLToPath(new URL(file, import.meta.url)), "utf8");
      return parse(raw) as Pack;
    }),
  );
}

export interface PageSignals {
  /** The page's HTML (excluding iframe contents). */
  html: string;
  /** Page, iframe and tab URLs. */
  urls: string[];
}

/** Providers traced on the page (`detect.page` in HTML, `detect.urls` in URLs). */
export function detectProviders(packs: Pack[], signals: PageSignals): Pack[] {
  const html = signals.html.toLowerCase();
  const urls = signals.urls.map((u) => u.toLowerCase());
  return packs.filter(
    (p) =>
      (p.detect?.page ?? []).some((n) => n && html.includes(n.toLowerCase())) ||
      (p.detect?.urls ?? []).some((n) => n && urls.some((u) => u.includes(n.toLowerCase()))),
  );
}

/**
 * Only information about providers this project appears to use goes into the prompt: ones named in the
 * project context/run and ones traced on the page. Empty if none; if a payment form opens later the notes
 * are added then (loop), so the prompt of sites without payments doesn't bloat.
 */
export function selectRelevantPacks(
  packs: Pack[],
  signals: { providers: Iterable<string> } & PageSignals,
): Pack[] {
  const names = new Set(Array.from(signals.providers, (p) => p.trim().toLowerCase()));
  const seen = new Set(detectProviders(packs, signals).map((p) => p.provider));
  return packs.filter((p) => names.has(p.provider.toLowerCase()) || seen.has(p.provider));
}

export type ProviderEnvironment = "sandbox" | "live";

/** Does the payment form come from the provider's sandbox or live environment (undefined if unknown). */
export function providerEnvironment(
  pack: Pack,
  signals: PageSignals,
): ProviderEnvironment | undefined {
  if (!pack.environment) return undefined;
  const haystack = [signals.html, ...signals.urls].join("\n");
  const matches = (patterns: string[]) => patterns.some((re) => new RegExp(re, "i").test(haystack));
  if (matches(pack.environment.sandbox ?? [])) return "sandbox";
  if (matches(pack.environment.live ?? [])) return "live";
  return undefined;
}

// The texts below go to the model in the prompt or as tool results: English.

/** A provider's notes for the prompt: information, checklist and test scenarios. */
export function providerNotes(pack: Pack): string {
  const scenarios = Object.keys(pack.test_cards ?? {});
  const lines = [`## ${pack.provider}`, pack.knowledge.trim()];
  if (pack.checks?.length) {
    lines.push(
      `Integration bugs worth checking with ${pack.provider} (report them only if you see them):`,
      ...pack.checks.map((c) => `- ${c}`),
    );
  }
  if (scenarios.length) {
    lines.push(`get_test_card scenarios for ${pack.provider}: ${scenarios.join(", ")}.`);
  }
  return lines.join("\n");
}

/** Live environment warning: test cards are declined, real cards get charged; payment shouldn't be tried. */
export function liveEnvironmentNote(pack: Pack): string {
  return (
    `Warning: the ${pack.provider} payment form on this page comes from ${pack.provider}'s live servers, not its sandbox. ` +
    "Test cards are declined there and a real card would be charged. Do not enter card details or submit the payment. " +
    "Test everything up to the payment step, then call finish and say in the summary that payment could not be tested " +
    `because the preview uses live ${pack.provider} keys. This is a configuration issue, not a bug in the shop.`
  );
}

/**
 * The tool result when a test card, code or typing into a card field is refused on a live form. Test
 * cards are declined in live anyway; repeated declines can trigger a fraud alert on the store's provider
 * account, so it's never tried.
 */
export function liveRefusalMessage(provider: string): string {
  return (
    `Refused: the ${provider} payment form on this page comes from ${provider}'s live servers, so no test card ` +
    "data is given or typed there. Do not try to pay. Test everything up to the payment step, then call finish " +
    `and say in the summary that payment could not be tested because the preview uses live ${provider} keys. ` +
    "This is a configuration issue, not a bug in the shop."
  );
}

export function getTestCard(packs: Pack[], provider: string, scenario: string) {
  const pack = packs.find((p) => p.provider === provider);
  const card = pack?.test_cards?.[scenario];
  if (card) return card;
  const available = Object.keys(pack?.test_cards ?? {});
  return {
    error:
      `No '${scenario}' test card is available for ${provider}.` +
      (available.length ? ` Available scenarios: ${available.join(", ")}.` : ""),
  };
}

/** Returns the provider's 3D Secure OTP code, valid only in its sandbox environment. */
export function getOtp(packs: Pack[], provider: string) {
  const otp = packs.find((p) => p.provider === provider)?.otp;
  return otp
    ? { otp, note: "Only valid in the provider's official sandbox." }
    : { error: `No sandbox OTP is available for ${provider}.` };
}
