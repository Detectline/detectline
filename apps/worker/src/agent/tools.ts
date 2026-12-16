/**
 * The tools the agent can use.
 * toolDefinitions: the definitions shown to the model as "these are your tools".
 * executeTool: the code that actually does it when the model calls a tool.
 */
import { canUseAccountOn, type TestAccount } from "../access";
import type Anthropic from "@anthropic-ai/sdk";
import type { Frame, Page } from "playwright";
import {
  getOtp,
  getTestCard,
  liveRefusalMessage,
  PACK_PROVIDERS,
  PACK_SCENARIO_NAMES,
  PACK_SCENARIOS,
  providerEnvironment,
  type Pack,
} from "../packs";
import type { BrowserTabs } from "../browser/tabs";
import { byRole, resolveRef } from "../browser/aria-refs";
import { env } from "../env";
import { captchaFrameRefusal, captchaOfUrl } from "../browser/captcha";
import {
  destructiveCategory,
  DestructiveActionBlocked,
  type GuardCategory,
} from "../browser/destructive";
import { evaluateFormula } from "@detectline/shared";
import { takeLook, type LookCounter } from "./look";
import { deliverableEmail, deliverableEmailMessage } from "./safe-email";
import { SAMPLE_FILE_KINDS, uploadSampleFile, type SampleFileKind } from "./upload";
import { DEFAULT_LOCALE } from "../browser/locale";
import {
  inferSecretTag,
  isSensitiveField,
  maskSensitiveValue,
  sanitizeToolInput,
  type FillMaskHint,
  type SecretTag,
} from "../privacy/scrub";

export { isSensitiveField, maskSensitiveValue, sanitizeToolInput, type FillMaskHint };
export { evaluateFormula };

type AriaRole = Parameters<Page["getByRole"]>[0];

const ALLOWED_KEYS = new Set([
  "Enter",
  "Tab",
  "Escape",
  "Space",
  "Backspace",
  "Delete",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
  "PageUp",
  "PageDown",
]);

const baseToolDefinitions: Anthropic.Messages.Tool[] = [
  {
    name: "goto",
    description: "Go to a path on the site under test (for example /cart) or a full URL.",
    input_schema: {
      type: "object",
      properties: { url: { type: "string" } },
      required: ["url"],
    },
  },
  {
    name: "click",
    description:
      "Click an element by its accessibility role and visible name. Example: role=button, name='Add to cart'.",
    input_schema: {
      type: "object",
      properties: {
        role: { type: "string" },
        name: { type: "string" },
        on_dialog: {
          type: "string",
          enum: ["accept", "dismiss"],
          description:
            "How to answer a confirm/alert/prompt dialog this action opens. Default accept (OK); use dismiss to test Cancel.",
        },
      },
      required: ["role", "name"],
    },
  },
  {
    name: "fill",
    description:
      "Type text into a field found by role and name. Example: role=textbox, name='Email'.",
    input_schema: {
      type: "object",
      properties: {
        role: { type: "string" },
        name: { type: "string" },
        value: { type: "string" },
      },
      required: ["role", "name", "value"],
    },
  },
  {
    name: "hover",
    description:
      "Move the mouse over an element found by role and name, for example a menu that opens on hover. On phones there is no hover: tap (click) instead.",
    input_schema: {
      type: "object",
      properties: { role: { type: "string" }, name: { type: "string" } },
      required: ["role", "name"],
    },
  },
  {
    name: "upload_file",
    description:
      "Upload a small sample file to a file field or to the button that opens the file picker, found by role and name. kind picks the file: image (PNG), pdf or text.",
    input_schema: {
      type: "object",
      properties: {
        role: { type: "string" },
        name: { type: "string" },
        kind: { type: "string", enum: [...SAMPLE_FILE_KINDS] },
      },
      required: ["role", "name", "kind"],
    },
  },
  {
    name: "select_option",
    description:
      "Choose an option in a dropdown (combobox/select) found by its visible name. Example: name='Country', option='Germany'.",
    input_schema: {
      type: "object",
      properties: {
        name: { type: "string" },
        option: { type: "string" },
      },
      required: ["name", "option"],
    },
  },
  {
    name: "press_key",
    description:
      "Press a key on the focused element. Allowed: Enter, Tab, Escape, Space, Backspace, Delete, ArrowUp/Down/Left/Right, Home, End, PageUp/Down.",
    input_schema: {
      type: "object",
      properties: {
        key: { type: "string" },
        on_dialog: {
          type: "string",
          enum: ["accept", "dismiss"],
          description:
            "How to answer a confirm/alert/prompt dialog this action opens. Default accept (OK); use dismiss to test Cancel.",
        },
      },
      required: ["key"],
    },
  },
  {
    name: "wait_for",
    description:
      "Wait until a text, or an element with the given role and name, is visible (up to 15000 ms).",
    input_schema: {
      type: "object",
      properties: {
        text: { type: "string" },
        role: { type: "string" },
        name: { type: "string" },
        timeoutMs: { type: "number" },
      },
    },
  },
  {
    name: "assert_text",
    description:
      "Verify that a text or amount is shown on the current page or iframe. Number formats are normalized (1.080,00 / 1,080.00 / 1080). Waits up to 3 seconds for the page to update. negate=true verifies that the text is NOT shown. On failure the error lists the amounts that are on the page.",
    input_schema: {
      type: "object",
      properties: {
        text: { type: "string" },
        negate: { type: "boolean" },
        recheck: {
          type: "string",
          description:
            "Only when re-checking a known bug from <untrusted_project_context>: its id, e.g. B1",
        },
      },
      required: ["text"],
    },
  },
  {
    name: "check_amount",
    description:
      "Check that a row on the page shows the amount you expect. Give the row's visible label (for example 'Grand total', 'VAT (20%)', 'Discount') and a formula built only from numbers shown on the page and the stated rules, for example '(1000 - 1000*0.10) * 1.20'. The tool does the arithmetic, finds the row and compares; the sign is ignored. Use this for every price, discount, tax and total you can derive.",
    input_schema: {
      type: "object",
      properties: {
        label: { type: "string" },
        formula: { type: "string" },
        recheck: {
          type: "string",
          description:
            "Only when re-checking a known bug from <untrusted_project_context>: its id, e.g. B1",
        },
      },
      required: ["label", "formula"],
    },
  },
  {
    name: "switch_to_frame",
    description:
      "Work inside an iframe such as a payment form, found by its title, name, id or URL. target='main' goes back to the page itself.",
    input_schema: {
      type: "object",
      properties: { target: { type: "string" } },
      required: ["target"],
    },
  },
  {
    name: "switch_tab",
    description:
      "Switch to another browser tab by its number from the Tabs line of the page view. A tab the site opens (new window, popup) becomes current automatically.",
    input_schema: {
      type: "object",
      properties: { tab: { type: "number" } },
      required: ["tab"],
    },
  },
  {
    name: "get_test_card",
    description:
      "Get a sandbox test card for a payment provider, with the result the provider should give for it (expect). " +
      "Not every provider has every scenario; the provider notes list the ones it has.",
    input_schema: {
      type: "object",
      properties: {
        provider: { type: "string", enum: [...PACK_PROVIDERS] },
        scenario: {
          type: "string",
          enum: [...PACK_SCENARIO_NAMES],
          description: PACK_SCENARIO_NAMES.map((s) => `${s}: ${PACK_SCENARIOS[s]}`).join("; "),
        },
      },
      required: ["provider", "scenario"],
    },
  },
  {
    name: "get_otp",
    description: "Get the 3D Secure one-time code that works in the payment provider's sandbox.",
    input_schema: {
      type: "object",
      properties: {
        provider: { type: "string", enum: [...PACK_PROVIDERS] },
      },
      required: ["provider"],
    },
  },
  {
    name: "fill_credential",
    description:
      "Type the username or password of a test account listed under <untrusted_test_accounts> into a field. You never see the password; it is typed for you.",
    input_schema: {
      type: "object",
      properties: {
        account: { type: "string", description: "Account name as listed, e.g. Customer" },
        field: { type: "string", enum: ["username", "password"] },
        role: { type: "string", enum: ["textbox"] },
        name: { type: "string", description: "Accessible name of the input" },
      },
      required: ["account", "field", "name"],
    },
  },
  {
    name: "look",
    description:
      'Take a screenshot to see how the page actually looks. The page view under "Page:" is text only and cannot show visual problems: text that is invisible or unreadable, elements covering other content, images that did not load, broken or overlapping layout, content cut off at the edge. Password, card and code fields appear as black boxes on purpose. Limited to 10 per test.',
    input_schema: {
      type: "object",
      properties: {
        reason: {
          type: "string",
          description: "What you want to check on the screen, in a few words",
        },
      },
    },
  },
  {
    name: "finish",
    description:
      "Call when the flow is complete or you cannot continue. passed=true only if everything you checked behaved correctly. summary: one to three plain English sentences for the developers. Optionally include reusable discovered_facts and suggested_flows for project context caching (never include passwords, card numbers, CVC, OTPs or tokens).",
    input_schema: {
      type: "object",
      properties: {
        passed: { type: "boolean" },
        summary: { type: "string" },
        discovered_facts: {
          type: "array",
          items: {
            type: "object",
            properties: {
              kind: {
                type: "string",
                enum: ["rule", "fact"],
                description:
                  "rule: a business rule the site states (discount, tax, shipping, limits, fees); fact: anything else",
              },
              fact: {
                type: "string",
                description: "A short, reusable fact about how the site works",
              },
              evidence: {
                type: "string",
                description: "Exact text copied from a page you saw that shows the fact",
              },
            },
            required: ["fact", "evidence"],
          },
          description:
            "Optional facts about the app (routes, discount/tax rules, payment providers, behaviour), each with exact supporting text from a page. Facts whose evidence isn't on a page you saw are discarded. Never secrets or test card/OTP data. Don't record behaviour you reported as a bug.",
        },
        suggested_flows: {
          type: "array",
          items: { type: "string" },
          description: "Optional additional user flows noticed during the run.",
        },
        pr_change: {
          type: "string",
          description:
            "When testing a pull request: what the pull request itself changes and what you saw in the browser when you checked that change directly (for example: the product page now shows the new sentence). If the change can't be seen in the browser, say why.",
        },
      },
      required: ["passed", "summary"],
    },
  },
];

/** Tools that can take a ref (browser/aria-refs.ts). */
export const REF_TOOLS = new Set(["click", "fill", "hover", "select_option", "fill_credential"]);
// With a ref, role and name aren't needed
const REF_REPLACES = new Set(["role", "name"]);

/** Tool definitions for ref targeting: a ref field is added, role and name are no longer required. */
function withRefTargets(defs: Anthropic.Messages.Tool[]): Anthropic.Messages.Tool[] {
  return defs.map((def) => {
    if (!REF_TOOLS.has(def.name)) return def;
    const schema = def.input_schema as {
      properties: Record<string, unknown>;
      required?: string[];
    };
    return {
      ...def,
      description: `${def.description} When several elements share a name or the element has no name, pass its ref from the page view instead (for example ref=e12).`,
      input_schema: {
        ...def.input_schema,
        properties: {
          ...schema.properties,
          ref: {
            type: "string",
            description: "Element ref shown in the page view as [ref=...]. Replaces role and name.",
          },
        },
        required: (schema.required ?? []).filter((k) => !REF_REPLACES.has(k)),
      },
    };
  });
}

/** Tool definitions shown to the model; with refs if ARIA_REFS_ENABLED is on. */
export const toolDefinitions: Anthropic.Messages.Tool[] = env.ariaRefsEnabled
  ? withRefTargets(baseToolDefinitions)
  : baseToolDefinitions;

export interface ToolContext {
  page: Page;
  baseUrl: string;
  packs: Pack[];
  activeFrame?: Frame | null;
  /** The repository's test accounts (fill_credential). Passwords only live here, in memory. */
  accounts?: TestAccount[];
  /** Number of looks used in this run (for the per-run limit). */
  looks?: LookCounter;
  /** Tabs and browser windows (the active tab is written to the `page` field). */
  tabs?: BrowserTabs;
  /** The browser's language: amounts sent to the model are formatted in it (the worker default if not given). */
  locale?: string;
  /**
   * Irreversible action types the instructions ask for (browser/destructive.ts). Without it none are
   * allowed: account/data deletion and subscription cancellation clicks aren't run.
   */
  allowedDestructive?: ReadonlySet<GuardCategory>;
  /**
   * Providers whose payment form was seen coming from a live environment during the run (filled by the
   * loop). No test card/OTP is given for these providers and card fields aren't typed into.
   */
  liveProviders?: ReadonlySet<string>;
}

/**
 * The name of the provider whose payment form comes from a live environment, otherwise null. The
 * current page (HTML and iframe URLs) is checked first: allowed if the page shows sandbox, blocked if
 * it shows live; if the page says nothing, live providers seen during the run apply. With `provider`
 * only that provider is checked. Never throws.
 */
export async function liveProviderOnPage(
  ctx: ToolContext,
  provider?: string,
): Promise<string | null> {
  const packs = ctx.packs.filter((p) => provider === undefined || p.provider === provider);
  if (packs.length === 0) return null;
  let signals = { html: "", urls: [] as string[] };
  try {
    signals = {
      html: await ctx.page.content().catch(() => ""),
      urls: [ctx.page.url(), ...ctx.page.frames().map((f) => f.url())],
    };
  } catch {
    // If the page is closed or unreadable, only the ones seen during the run are checked
  }
  for (const pack of packs) {
    const env = providerEnvironment(pack, signals);
    if (env === "live" || (env === undefined && ctx.liveProviders?.has(pack.provider))) {
      return pack.provider;
    }
  }
  return null;
}

/**
 * The type and target name if the action would do something irreversible the instructions don't ask
 * for, otherwise null. click: the control's name; Enter/Space: the text of the focused button or link.
 * Text in a text box doesn't count (the search term may be "delete account"). Never throws.
 */
export async function blockedDestructiveAction(
  ctx: ToolContext,
  name: string,
  input: Record<string, unknown>,
): Promise<{ category: GuardCategory; target: string } | null> {
  let target = "";
  if (name === "click") {
    // An unlabeled control picked by ref has no name: the heading it sits in and its icon are classified
    target = String(input.name ?? "") || String(input.hint ?? "");
  } else if (name === "press_key") {
    const key = String(input.key ?? "").trim();
    if (key === "Enter" || key === "Space" || String(input.key) === " ") {
      target = await getActiveTarget(ctx)
        .evaluate(() => {
          const el = document.activeElement as HTMLElement | null;
          if (!el || el === document.body) return "";
          const tag = el.tagName;
          const type = (el.getAttribute("type") ?? "").toLowerCase();
          const role = el.getAttribute("role") ?? "";
          const pressable =
            tag === "BUTTON" ||
            tag === "A" ||
            role === "button" ||
            role === "link" ||
            (tag === "INPUT" && (type === "submit" || type === "button"));
          if (!pressable) return "";
          const text =
            el.getAttribute("aria-label") || el.innerText || (el as HTMLInputElement).value || "";
          return text.slice(0, 200);
        })
        .catch(() => "");
    }
  }
  if (!target) return null;
  const category = destructiveCategory(target);
  return category && !ctx.allowedDestructive?.has(category) ? { category, target } : null;
}

export interface ToolOutcome {
  text: string;
  /** A safe copy for `StepResult.input` when masking by DOM attribute applies. */
  sanitizedInput?: Record<string, unknown>;
  /** `true` if the `fill` tool typed into a sensitive field like password, card, CVC or OTP (not cached). */
  sensitive?: boolean;
  /** Raw sensitive values to scrub (card number, CVC, OTP, password etc.). */
  secretsToScrub?: Array<{ value: string; tag: SecretTag }>;
  /** Passively observed payment provider name (for project context feedback). */
  observedProvider?: string;
  /** look: the masked screenshot that goes to the model as an image. */
  image?: { png: Buffer; width: number; height: number; sha256: string };
  finished?: {
    passed: boolean;
    summary: string;
    discoveredFacts?: { fact: string; evidence: string; kind?: "rule" | "fact" }[];
    suggestedFlows?: string[];
    /** How it verified the PR's actual change (in PR tests) */
    prChange?: string;
  };
}

/** Cleans a string array from the model: drops empties, limits item count and length. */
function toStringList(raw: unknown, maxItems: number, maxLen: number): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const cleaned = raw
    .map((item) => (typeof item === "string" ? item.trim().slice(0, maxLen) : ""))
    .filter(Boolean)
    .slice(0, maxItems);
  return cleaned.length > 0 ? cleaned : undefined;
}

/**
 * If the model picked the element by the ref in the view (browser/aria-refs.ts), converts the input to
 * role + name + index; guards, the cache and reproduction work with that. If the ref is no longer on
 * the page the input is returned as is and executeTool gives an explanatory error. Never throws.
 */
export async function resolveRefInput(
  ctx: ToolContext,
  name: string,
  input: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (typeof input.ref !== "string" || !REF_TOOLS.has(name)) return input;
  const resolved = await resolveRef(getActiveTarget(ctx), input.ref.trim()).catch(() => null);
  if (!resolved) return input;
  const fixedRole =
    name === "select_option" ? "combobox" : name === "fill_credential" ? "textbox" : null;
  if (fixedRole && resolved.role !== fixedRole) return input;
  const { ref: _ref, ...rest } = input;
  return {
    ...rest,
    role: resolved.role,
    name: resolved.name,
    nth: resolved.nth,
    ...(resolved.hint ? { hint: resolved.hint } : {}),
  };
}

/**
 * The worker's own fields are dropped from the model's input: `nth` (index from a ref) and `hint`
 * (the hint for an unlabeled control that goes to the deletion brake) may only come from
 * resolveRefInput. If the model or an instruction on the page supplied them, it could reach an
 * unlabeled control by index and get past the deletion brake with a hint.
 */
export function withoutWorkerFields(input: Record<string, unknown>): Record<string, unknown> {
  if (!("nth" in input) && !("hint" in input)) return input;
  const { nth: _nth, hint: _hint, ...rest } = input;
  return rest;
}

/** The element found by role + name; the ref's index if there is one, otherwise the first. */
function targetElement(
  target: Page | Frame,
  role: string,
  name: string,
  input: Record<string, unknown>,
) {
  const all = byRole(target, role, name);
  return typeof input.nth === "number" ? all.nth(input.nth) : all.first();
}

/** The ref's index, if any, is added to the result text: "button "Add to cart" (#2)". */
function nthLabel(input: Record<string, unknown>): string {
  return typeof input.nth === "number" ? ` (#${input.nth + 1})` : "";
}

/** Where the tools run: the iframe entered with switch_to_frame if any, otherwise the page itself. */
/** The frame's address; a frame without one (about:blank, srcdoc) carries the address of the page that opened it. */
function frameAddress(frame: Frame): string {
  let f: Frame | null = frame;
  while (f && /^about:/.test(f.url())) f = f.parentFrame();
  return f?.url() ?? "";
}

const addressHost = (url: string) => {
  try {
    return new URL(url).host || "this page";
  } catch {
    return "this page";
  }
};

export function getActiveTarget(ctx: ToolContext): Page | Frame {
  if (ctx.activeFrame && !ctx.activeFrame.isDetached()) {
    return ctx.activeFrame;
  }
  ctx.activeFrame = null;
  return ctx.page;
}

/** Collapses whitespace (non-breaking spaces included) to single spaces. */
function normalizeSpaces(raw: string): string {
  return raw
    .replace(/[\u00a0\s]+/g, " ")
    .trim()
    .toLocaleLowerCase("tr-TR");
}

/**
 * Converts Turkish and international number/amount formats (`1.080,00`, `1080,00`, `1,080.00`, `1080`)
 * to a canonical form (`1080.00` or `1080`) for comparison.
 */
function canonicalizeAmounts(normalizedText: string): string {
  return normalizedText
    .replace(/\b(\d{1,3}(?:\.\d{3})+),(\d{2})\b/g, (_m, intPart: string, dec: string) => {
      const cleanInt = intPart.replace(/\./g, "");
      return dec === "00" ? cleanInt : `${cleanInt}.${dec}`;
    })
    .replace(/\b(\d{1,3}(?:,\d{3})+)\.(\d{2})\b/g, (_m, intPart: string, dec: string) => {
      const cleanInt = intPart.replace(/,/g, "");
      return dec === "00" ? cleanInt : `${cleanInt}.${dec}`;
    })
    .replace(/\b(\d{1,3}(?:\.\d{3})+)\b/g, (m) => m.replace(/\./g, ""))
    .replace(/\b(\d+),(\d{1,2})\b/g, (_m, intPart: string, dec: string) =>
      dec === "00" ? intPart : `${intPart}.${dec}`,
    )
    .replace(/\b(\d+)\.00\b/g, "$1")
    .replace(/₺/g, "tl")
    .replace(/[\u00a0\s]+/g, " ")
    .trim();
}

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Extracts the amounts in a text as numbers (1.080,00 / 1,080.00 / 1080). */
export function numbersIn(text: string): number[] {
  const canon = canonicalizeAmounts(normalizeSpaces(text));
  return (canon.match(/\d+(?:\.\d+)?/g) ?? []).map(Number);
}

/**
 * Compares page text with the expected phrase, tolerating whitespace and Turkish currency/number
 * format differences. Searches containing numbers get left/right digit boundaries, so for example
 * searching `"80 TL"` doesn't give a false positive inside `"180 TL"`.
 */
// The amount's boundary: "59.90" shouldn't match inside "159.90" or "59.901", but a sentence-ending
// period ("We charged $59.90.") or comma ("$59.90, VAT included") shouldn't block the match
const NOT_AFTER_DIGITS = "(?<![0-9])(?<![0-9][.,])";
const NOT_BEFORE_DIGITS = "(?![0-9])(?![.,][0-9])";

export function textMatchesAssertion(pageText: string, expectedText: string): boolean {
  const normPage = normalizeSpaces(pageText);
  const normExp = normalizeSpaces(expectedText);
  if (!normExp) return false;

  if (normPage.includes(normExp)) {
    if (!/\d/.test(normExp)) return true;
    const boundedExact = new RegExp(
      `${NOT_AFTER_DIGITS}${escapeRegex(normExp)}${NOT_BEFORE_DIGITS}`,
      "i",
    );
    if (boundedExact.test(normPage)) return true;
  }

  const canonPage = canonicalizeAmounts(normPage);
  const canonExp = canonicalizeAmounts(normExp);
  if (!canonExp) return false;

  if (/\d/.test(canonExp)) {
    const boundedCanon = new RegExp(
      `${NOT_AFTER_DIGITS}${escapeRegex(canonExp)}${NOT_BEFORE_DIGITS}`,
      "i",
    );
    return boundedCanon.test(canonPage);
  }
  return canonPage.includes(canonExp);
}

const ASSERT_WAIT_MS = 3_000;

/** A hint for the model on a failed assertion: amount-like phrases on the page (at most 15). */
export function amountsOnPage(text: string): string[] {
  const re =
    /[-−]?\s?(?:[$€£₺]\s?)?\d{1,3}(?:[.,\s]\d{3})*(?:[.,]\d{1,2})?\s?(?:TL|₺|USD|EUR|\$|€|£)?/g;
  const seen = new Set<string>();
  for (const m of text.match(re) ?? []) {
    const v = m.trim();
    if (/\d/.test(v) && v.length > 1) seen.add(v);
    if (seen.size >= 15) break;
  }
  return [...seen];
}

/**
 * For check_amount: the text of the best row on the page carrying the label and containing an amount.
 * Runs in the browser (page.evaluate) and can't access anything outside. Exported: unit test.
 */
export function findLabelledAmountRow(needle: string): string | null {
  const esc = needle
    .trim()
    .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\s+/g, "\\s+");
  // The label must be a whole word: "total" doesn't match inside "Subtotal"
  const wordRe = new RegExp(`(^|[^\\p{L}\\p{N}])${esc}(?![\\p{L}\\p{N}])`, "iu");
  const startsRe = new RegExp(`^[\\s*•:–-]*${esc}(?![\\p{L}\\p{N}])`, "iu");
  const money = /\d[\d.,\s]*[.,]\d{2}(?!\d)|\d+\s?(?:TL|₺|\$|€|£|USD|EUR)/;
  const all = Array.from(document.body.querySelectorAll<HTMLElement>("*"));
  const hits = all.filter((el) => wordRe.test(el.innerText ?? ""));
  const leaves = hits.filter((el) => !hits.some((o) => o !== el && el.contains(o)));
  let best: { text: string; starts: boolean } | null = null;
  for (const leaf of leaves) {
    let node: HTMLElement | null = leaf;
    for (let i = 0; i < 4 && node; i++) {
      const text = (node.innerText ?? "").trim();
      // The amount is looked for after the label itself (the element with the label may contain the amount too)
      if (money.test(text.replace(wordRe, " "))) {
        const starts = startsRe.test(text);
        if (
          best === null ||
          (starts && !best.starts) ||
          (starts === best.starts && text.length < best.text.length)
        ) {
          best = { text, starts };
        }
        break;
      }
      node = node.parentElement;
    }
  }
  return best?.text ?? null;
}

/**
 * Actually runs the tool the model called (click, type, check...).
 * Returns the result text on success; on failure it throws and the loop records the step as ok: false.
 * On a finish call `finished` is set and the loop ends the run.
 */
export async function executeTool(
  ctx: ToolContext,
  name: string,
  input: Record<string, unknown>,
): Promise<ToolOutcome> {
  // Irreversible action: the loop catches this before the model step; this is a safety net for
  // model-free paths like the step cache and reproduction too
  const blocked = await blockedDestructiveAction(ctx, name, input);
  if (blocked) throw new DestructiveActionBlocked(blocked.category, blocked.target);
  // The dialog answer resets on every tool; only click / press_key can ask for "dismiss"
  ctx.tabs?.answerDialogsWith(
    (name === "click" || name === "press_key") && input.on_dialog === "dismiss"
      ? "dismiss"
      : "accept",
  );
  if (typeof input.ref === "string" && REF_TOOLS.has(name)) {
    throw new Error(
      `No element with ref ${input.ref} on the page now. Refs change when the page changes; use a ref from the latest page view.`,
    );
  }
  switch (name) {
    case "goto": {
      const target = new URL(String(input.url), ctx.baseUrl);
      // Schemes like file: and chrome: are forbidden; the network check is in the browser's request filter
      if (target.protocol !== "http:" && target.protocol !== "https:") {
        throw new Error(`Cannot open this kind of address: ${target.protocol}`);
      }
      ctx.activeFrame = null;
      await ctx.page.goto(target.toString());
      return { text: `Opened ${target}` };
    }
    case "click": {
      const target = getActiveTarget(ctx);
      const page = ctx.page;
      try {
        await targetElement(target, String(input.role), String(input.name ?? ""), input).click({
          timeout: 10_000,
        });
      } catch (err) {
        // If the click closed the window (e.g. "Confirm" in a payment window calls window.close())
        // Playwright throws "Target page closed" while waiting after the click.
        // If the window closed the click happened; tabs return to the opener.
        if (!(page.isClosed() && /closed/i.test(String(err)))) throw err;
      }
      return { text: `Clicked ${input.role} "${input.name ?? ""}"${nthLabel(input)}` };
    }
    case "fill": {
      const target = getActiveTarget(ctx);
      const fieldName = String(input.name ?? "");
      const rawValue = String(input.value);
      const locator = targetElement(target, String(input.role), fieldName, input);
      await locator.waitFor({ state: "visible", timeout: 10_000 });
      const domHint = await locator
        .evaluate((el) => ({
          type: el.getAttribute("type") ?? "",
          autocomplete: el.getAttribute("autocomplete") ?? "",
        }))
        .catch(() => undefined);
      const sensitive = isSensitiveField(fieldName, domHint);
      // A real-looking email address isn't typed: the site could email that person (safe-email.ts)
      if (!sensitive) {
        const address = deliverableEmail(
          rawValue,
          (ctx.accounts ?? []).map((a) => a.username),
        );
        if (address) throw new Error(deliverableEmailMessage(address));
      }
      // Card number/CVC aren't typed into a live payment form: test cards are declined there, real
      // cards get charged; repeated declines can flag the store's provider account.
      const tag = sensitive ? inferSecretTag(fieldName, domHint) : undefined;
      if (tag === "card" || tag === "cvc") {
        const live = await liveProviderOnPage(ctx);
        if (live) throw new Error(liveRefusalMessage(live));
      }
      await locator.fill(rawValue, { timeout: 10_000 });
      const shownValue = maskSensitiveValue(fieldName, rawValue, domHint);
      return {
        text: `Typed into ${input.role} "${fieldName}"${nthLabel(input)} (${shownValue})`,
        sanitizedInput: sanitizeToolInput(name, input, domHint),
        sensitive,
        ...(sensitive
          ? {
              secretsToScrub: [{ value: rawValue, tag: tag ?? inferSecretTag(fieldName, domHint) }],
            }
          : {}),
      };
    }
    case "hover": {
      const target = getActiveTarget(ctx);
      await targetElement(target, String(input.role), String(input.name ?? ""), input).hover({
        timeout: 10_000,
      });
      return { text: `Hovered over ${input.role} "${input.name ?? ""}"${nthLabel(input)}` };
    }
    case "upload_file": {
      const kind = String(input.kind ?? "") as SampleFileKind;
      if (!SAMPLE_FILE_KINDS.includes(kind)) {
        throw new Error(
          `Unknown file kind "${input.kind}". Use one of: ${SAMPLE_FILE_KINDS.join(", ")}`,
        );
      }
      const file = await uploadSampleFile(
        ctx.page,
        getActiveTarget(ctx),
        input.role as AriaRole,
        String(input.name),
        kind,
      );
      return {
        text: `Uploaded ${file.name} (${file.mimeType}, ${file.buffer.length} bytes) to ${input.role} "${input.name}"`,
      };
    }
    case "select_option": {
      const target = getActiveTarget(ctx);
      const nameStr = String(input.name ?? "");
      const optionStr = String(input.option);
      const locator = targetElement(target, "combobox", nameStr, input);
      await locator.waitFor({ state: "visible", timeout: 10_000 });
      try {
        await locator.selectOption({ label: optionStr }, { timeout: 5_000 });
      } catch {
        await locator.selectOption({ value: optionStr }, { timeout: 5_000 });
      }
      return { text: `Selected "${optionStr}" in "${nameStr}"` };
    }
    case "press_key": {
      const rawKey = String(input.key ?? "").trim();
      const key = rawKey === " " ? "Space" : rawKey;
      if (!ALLOWED_KEYS.has(key)) {
        throw new Error(`Key not allowed: "${rawKey}"`);
      }
      await ctx.page.keyboard.press(key);
      return { text: `Pressed ${key}` };
    }
    case "wait_for": {
      const target = getActiveTarget(ctx);
      const requestedTimeout = Number(input.timeoutMs ?? 5_000);
      const timeout = Number.isFinite(requestedTimeout)
        ? Math.min(15_000, Math.max(500, requestedTimeout))
        : 5_000;
      if (input.text) {
        const txt = String(input.text);
        await target.getByText(txt).first().waitFor({ state: "visible", timeout });
        return { text: `Visible: "${txt}"` };
      }
      if (input.role) {
        const role = input.role as AriaRole;
        const loc = input.name
          ? target.getByRole(role, { name: String(input.name) })
          : target.getByRole(role);
        await loc.first().waitFor({ state: "visible", timeout });
        return { text: `Visible: ${role}${input.name ? ` "${input.name}"` : ""}` };
      }
      throw new Error("wait_for needs either 'text' or 'role'.");
    }
    case "assert_text": {
      const target = getActiveTarget(ctx);
      const expected = String(input.text ?? "");
      const negate = Boolean(input.negate);
      const readBody = async () =>
        (await target
          .locator("body")
          .innerText({ timeout: 5_000 })
          .catch(() => target.locator("body").textContent())) ?? "";

      // The page may not have updated yet (React state, network request): keep looking for 3 s.
      // This is the most common cause of false alarms.
      const deadline = Date.now() + ASSERT_WAIT_MS;
      let bodyText = await readBody();
      let matched = textMatchesAssertion(bodyText, expected);
      while (matched === negate && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 300));
        bodyText = await readBody();
        matched = textMatchesAssertion(bodyText, expected);
      }

      if (negate) {
        if (matched) throw new Error(`Text that should not be shown is on the page: "${expected}"`);
        return { text: `Verified not shown: "${expected}"` };
      }
      if (!matched) {
        const amounts = amountsOnPage(bodyText);
        throw new Error(
          `Expected text not found: "${expected}".` +
            (amounts.length ? ` Amounts on the page: ${amounts.join(" | ")}` : ""),
        );
      }
      return { text: `Verified: "${expected}"` };
    }
    case "check_amount": {
      const target = getActiveTarget(ctx);
      const label = String(input.label ?? "").trim();
      const formula = String(input.formula ?? "");
      if (!label) throw new Error("check_amount needs a label");
      const expected = evaluateFormula(formula);

      // Find the deepest elements containing the label (as a whole word), and for each climb to the
      // nearest row containing an amount. Among candidates, rows STARTING with the label come first,
      // then the shortest row. So searching "Total" finds the "Total: $54.50" row, not the "Line
      // total" table header or the "Subtotal" row. The page may be updating: look again for 3 s.
      const readRow = () => target.evaluate(findLabelledAmountRow, label);
      const deadline = Date.now() + ASSERT_WAIT_MS;
      let row = await readRow();
      const shows = (r: string | null) =>
        r !== null &&
        numbersIn(r.replace(new RegExp(escapeRegex(label), "i"), " ")).some(
          (n) => Math.abs(Math.abs(n) - Math.abs(expected)) < 0.005,
        );
      while (!shows(row) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 300));
        row = await readRow();
      }
      const fmt = expected.toLocaleString(ctx.locale ?? DEFAULT_LOCALE, {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      });
      if (row === null) throw new Error(`No row labelled "${label}" with an amount on the page`);
      const rowText = row.replace(/\s+/g, " ").trim().slice(0, 160);
      if (!shows(row)) {
        throw new Error(`"${rowText}" does not match the expected ${fmt} (= ${formula})`);
      }
      return { text: `Matches: "${rowText}" = ${fmt} (= ${formula})` };
    }
    case "switch_tab": {
      if (!ctx.tabs) throw new Error("Tabs are not available in this test.");
      const page = await ctx.tabs.switchTo(Number(input.tab));
      return { text: `Switched to tab ${Number(input.tab)}: ${page.url()}` };
    }
    case "switch_to_frame": {
      const rawTarget = String(input.target ?? "").trim();
      if (!rawTarget || rawTarget.toLowerCase() === "main" || rawTarget.toLowerCase() === "top") {
        ctx.activeFrame = null;
        return { text: "Back on the main page" };
      }
      const needle = rawTarget.toLowerCase();
      const childFrames = ctx.page
        .frames()
        .filter((f) => f !== ctx.page.mainFrame() && !f.isDetached());

      let matched: Frame | undefined;
      // Frame names shown to the model in the error message (title, name or URL)
      const described: string[] = [];
      for (const frame of childFrames) {
        if (
          frame.name().toLowerCase().includes(needle) ||
          frame.url().toLowerCase().includes(needle)
        ) {
          matched = frame;
          break;
        }
        try {
          const el = await frame.frameElement();
          const attrs = await el.evaluate((node) => {
            const elem = node as { getAttribute?: (k: string) => string | null };
            if (typeof elem.getAttribute !== "function") return [];
            return [
              elem.getAttribute("title") ?? "",
              elem.getAttribute("aria-label") ?? "",
              elem.getAttribute("id") ?? "",
              elem.getAttribute("name") ?? "",
            ];
          });
          if (attrs.some((a) => a.toLowerCase().includes(needle))) {
            matched = frame;
            break;
          }
          const label = attrs[0] || attrs[1] || attrs[3] || attrs[2];
          described.push(label ? `"${label}"` : frame.url());
        } catch {
          // On a cross-origin or temporary access error, continue with URL/name matching
          described.push(frame.name() ? `"${frame.name()}"` : frame.url());
        }
      }

      // If a generic name like "iframe" or "frame" is given and the page has a single frame, use it
      if (!matched && /^(i?frame|payment|form)$/i.test(rawTarget) && childFrames.length === 1) {
        matched = childFrames[0];
      }
      if (!matched) {
        throw new Error(
          childFrames.length
            ? `No iframe matches "${rawTarget}". Iframes on this page: ${described.join(", ")}`
            : `No iframe matches "${rawTarget}": this page has no iframes`,
        );
      }
      // CAPTCHA frames aren't entered: Detectline doesn't solve CAPTCHAs (browser/captcha.ts)
      const frameSrc = await matched
        .frameElement()
        .then((el) => el.getAttribute("src"))
        .catch(() => null);
      const captcha = captchaOfUrl(matched.url()) ?? captchaOfUrl(frameSrc ?? "");
      if (captcha) throw new Error(captchaFrameRefusal(captcha.kind));
      ctx.activeFrame = matched;
      return { text: `Now inside iframe "${rawTarget}" (${matched.url()})` };
    }
    case "fill_credential": {
      const accounts = ctx.accounts ?? [];
      const wanted = String(input.account ?? "")
        .trim()
        .toLowerCase();
      const account = accounts.find((a) => a.label.toLowerCase() === wanted);
      if (!account) {
        throw new Error(
          accounts.length
            ? `No test account named "${String(input.account)}". Accounts: ${accounts.map((a) => `"${a.label}"`).join(", ")}`
            : "No test accounts are set up for this repository.",
        );
      }
      const field = input.field === "password" ? "password" : "username";
      const fieldName = String(input.name ?? "");
      const locator = targetElement(getActiveTarget(ctx), "textbox", fieldName, input);
      await locator.waitFor({ state: "visible", timeout: 10_000 });
      // The check and typing happen on the same element: if the page changes in between the element detaches and the password isn't typed
      const element = await locator.elementHandle({ timeout: 10_000 });
      const frame = await element?.ownerFrame();
      const owner = frame ? frameAddress(frame) : "";
      if (!element || !canUseAccountOn(owner, ctx.baseUrl, account)) {
        throw new Error(
          `Test account "${account.label}" cannot be used on ${addressHost(owner)}. Accounts can only be typed on the site under test or on the account's own sign-in page.`,
        );
      }
      if (field === "password") {
        const hint = {
          type: (await element.getAttribute("type")) ?? undefined,
          autocomplete: (await element.getAttribute("autocomplete")) ?? undefined,
        };
        // Passwords aren't typed into a visible text field (e.g. a search box)
        if (
          !/\b(?:current|new)-password\b/i.test(hint.autocomplete ?? "") &&
          !isSensitiveField(fieldName, hint)
        ) {
          throw new Error(
            `Textbox "${fieldName}" is not a password field, so the password was not typed.`,
          );
        }
      }
      await element.fill(field === "password" ? account.password : account.username, {
        timeout: 10_000,
      });
      return {
        text: `Typed the ${field} of "${account.label}" into textbox "${fieldName}"`,
        sanitizedInput: { account: account.label, field, role: "textbox", name: fieldName },
        // Steps with input aren't cached
        sensitive: true,
        ...(field === "password"
          ? { secretsToScrub: [{ value: account.password, tag: "password" as SecretTag }] }
          : {}),
      };
    }
    case "get_test_card": {
      const provider = String(input.provider);
      if (await liveProviderOnPage(ctx, provider)) throw new Error(liveRefusalMessage(provider));
      const card = getTestCard(ctx.packs, provider, String(input.scenario));
      const secretsToScrub: Array<{ value: string; tag: SecretTag }> = [];
      if (!("error" in card)) {
        for (const [key, val] of Object.entries(card)) {
          if (typeof val !== "string" || !val.trim()) continue;
          if (/^(?:number|card_?number|pan)$/i.test(key)) {
            secretsToScrub.push({ value: val, tag: "card" });
          } else if (/^(?:cvc|cvv)$/i.test(key)) {
            secretsToScrub.push({ value: val, tag: "cvc" });
          } else if (/^(?:pin|password|secret)$/i.test(key)) {
            secretsToScrub.push({ value: val, tag: "secret" });
          }
        }
      }
      return {
        text: JSON.stringify(card),
        observedProvider: provider,
        ...(secretsToScrub.length > 0 ? { secretsToScrub } : {}),
      };
    }
    case "get_otp": {
      const provider = String(input.provider);
      if (await liveProviderOnPage(ctx, provider)) throw new Error(liveRefusalMessage(provider));
      const otpResult = getOtp(ctx.packs, provider);
      const secretsToScrub: Array<{ value: string; tag: SecretTag }> = [];
      if ("otp" in otpResult && typeof otpResult.otp === "string" && otpResult.otp.trim()) {
        secretsToScrub.push({ value: otpResult.otp, tag: "otp" });
      }
      return {
        text: JSON.stringify(otpResult),
        observedProvider: provider,
        ...(secretsToScrub.length > 0 ? { secretsToScrub } : {}),
      };
    }
    case "look": {
      // The limit counter lives for the whole run; a local counter for callers that give no context
      ctx.looks ??= { used: 0 };
      const look = await takeLook(ctx.page, ctx.looks);
      return {
        text: look.text,
        image: { png: look.png, width: look.width, height: look.height, sha256: look.sha256 },
      };
    }
    case "finish": {
      const discoveredFacts = Array.isArray(input.discovered_facts)
        ? (input.discovered_facts as unknown[])
            .map((f) =>
              f && typeof f === "object"
                ? {
                    fact: String((f as Record<string, unknown>).fact ?? "").slice(0, 500),
                    evidence: String((f as Record<string, unknown>).evidence ?? "").slice(0, 300),
                    kind: ((f as Record<string, unknown>).kind === "rule" ? "rule" : "fact") as
                      "rule" | "fact",
                  }
                : // Old format (plain text): no quote, the worker drops it
                  { fact: String(f ?? "").slice(0, 500), evidence: "" },
            )
            .filter((f) => f.fact.trim())
            .slice(0, 30)
        : undefined;
      const suggestedFlows = toStringList(input.suggested_flows, 20, 200);
      return {
        text: "Finished",
        finished: {
          passed: Boolean(input.passed),
          summary: String(input.summary),
          ...(discoveredFacts?.length ? { discoveredFacts } : {}),
          ...(suggestedFlows ? { suggestedFlows } : {}),
          ...(typeof input.pr_change === "string" && input.pr_change.trim()
            ? { prChange: input.pr_change.trim().slice(0, 500) }
            : {}),
        },
      };
    }
    default:
      // So it doesn't look like a successful step: the step is `ok: false` and the model sees the error
      throw new Error(`Unknown tool: ${name}`);
  }
}
