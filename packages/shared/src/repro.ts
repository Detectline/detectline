/**
 * Repro file: turns a test's steps into a runnable Playwright test.
 * Developers run it with `npx playwright test` and see on their own machine what Detectline saw.
 * For a failed test the file fails at the check where the problem is and passes once it's fixed;
 * for a passed test it's a regression test.
 *
 * A pure function (no Playwright dependency): the api can build the file on demand from the steps
 * in the database, for past tests too.
 *
 * Security: the file is code that runs on the developer's machine, while the step texts come from
 * the model and the site. No value is written into code directly: texts become safe strings with
 * `lit()`, comments a single line with `comment()`, and tool names come from a fixed list.
 * Masked values (passwords, cards, OTPs) never go into the file; they're read from environment variables.
 *
 * The reader is the customer's developer, so texts in the file are in English.
 */
import { evaluateFormula } from "./formula";
import { REPRO_HELPERS_SOURCE } from "./repro-helpers";
import type { RunDevice, StepResult } from "./schemas";

/** Browser context settings; the same as the worker's device profiles (a worker test checks). */
export interface ReproDeviceContext {
  viewport: { width: number; height: number };
  userAgent?: string;
  deviceScaleFactor?: number;
  isMobile?: boolean;
  hasTouch?: boolean;
}

export const REPRO_DEVICE_CONTEXTS: Record<RunDevice, ReproDeviceContext> = {
  desktop: { viewport: { width: 1280, height: 800 } },
  galaxy_s24: {
    viewport: { width: 360, height: 780 },
    userAgent:
      "Mozilla/5.0 (Linux; Android 14; SM-S921U) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.8154.6 Mobile Safari/537.36",
    deviceScaleFactor: 3,
    isMobile: true,
    hasTouch: true,
  },
  pixel_10_pro: {
    viewport: { width: 427, height: 876 },
    userAgent:
      "Mozilla/5.0 (Linux; Android 16; Pixel 10 Pro) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.8154.6 Mobile Safari/537.36",
    deviceScaleFactor: 3,
    isMobile: true,
    hasTouch: true,
  },
  iphone_17_pro: {
    viewport: { width: 402, height: 681 },
    userAgent:
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.2 Mobile/15E148 Safari/604.1",
    deviceScaleFactor: 3,
    isMobile: true,
    hasTouch: true,
  },
};

/** Devices that run in a browser other than Chromium (iPhone: Safari's engine, WebKit). */
export const REPRO_DEVICE_BROWSER: Partial<Record<RunDevice, "webkit">> = {
  iphone_17_pro: "webkit",
};

export interface ReproInput {
  runId: string;
  baseUrl: string;
  flowName: string;
  status: string;
  steps: StepResult[];
  summary?: string | null;
  device?: RunDevice | null;
  prNumber?: number | null;
  prTitle?: string | null;
}

export interface ReproSpec {
  filename: string;
  content: string;
}

/** A safe string literal: quotes, backslashes and line breaks escaped. */
export function lit(value: unknown): string {
  return JSON.stringify(String(value ?? ""))
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

/** A one-line comment: line breaks and control characters removed, length limited. */
export function comment(text: string, max = 300): string {
  // eslint-disable-next-line no-control-regex
  const clean = text.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").trim();
  return `// ${clean.length > max ? `${clean.slice(0, max)}…` : clean}`;
}

const MASKED_RE = /^\*{4}\d{0,4}$|\[REDACTED/;
const isMasked = (v: unknown) => typeof v === "string" && MASKED_RE.test(v);
const hasMaskedValue = (input: Record<string, unknown>) =>
  Object.values(input).some((v) => typeof v === "string" && v.includes("[REDACTED"));

const CHECK_TOOLS = new Set(["assert_text", "check_amount"]);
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
const UPLOAD_KINDS = new Set(["image", "pdf", "text"]);

const str = (v: unknown) => (typeof v === "string" ? v : v == null ? "" : String(v));
const envName = (s: string) =>
  s
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40) || "X";

/** A full URL to the test's own site, turned into a path so it works when BASE_URL changes. */
function relativeToRun(url: string, baseUrl: string): string {
  try {
    const base = new URL(baseUrl);
    const to = new URL(url, base);
    if (to.origin === base.origin) return `${to.pathname}${to.search}${to.hash}` || "/";
    return to.toString();
  } catch {
    return url;
  }
}

interface Ctx {
  input: ReproInput;
  env: Array<{ name: string; what: string }>;
}

/** A step's lines in the file (empty: nothing is written). */
function stepLines(step: StepResult, ctx: Ctx): string[] {
  const input = (step.input ?? {}) as Record<string, unknown>;
  const n = step.index;
  const isCheck = CHECK_TOOLS.has(step.action);

  if (!step.ok && !isCheck) {
    // A step the agent tried but couldn't do is the agent's failure, not the app's; terminal steps
    // (error, timeout, max_steps) aren't actions to repeat either
    if (step.action === "finish") return [];
    return [comment(`Step ${n} (${safeAction(step.action)}) failed during the run; skipped.`)];
  }
  if (step.action !== "fill" && hasMaskedValue(input)) {
    return [comment(`Step ${n} (${safeAction(step.action)}) contains a masked value; skipped.`)];
  }
  const failedNote = !step.ok
    ? [comment("Failed during the Detectline run: the problem shows here.")]
    : [];

  switch (step.action) {
    case "goto":
      return [`await dl.goto(${lit(relativeToRun(str(input.url), ctx.input.baseUrl))});`];
    case "click": {
      const dialog = input.on_dialog === "dismiss" ? `, { dialog: "dismiss" }` : "";
      return [`await dl.click(${lit(input.role)}, ${lit(input.name)}${dialog});`];
    }
    case "fill": {
      if (isMasked(input.value)) {
        const name = `DETECTLINE_FILL_${n}`;
        ctx.env.push({ name, what: `value for ${str(input.role)} "${str(input.name)}"` });
        return [
          comment(`Masked in the run: set ${name}.`),
          `await dl.fill(${lit(input.role)}, ${lit(input.name)}, process.env.${name} ?? "");`,
        ];
      }
      return [`await dl.fill(${lit(input.role)}, ${lit(input.name)}, ${lit(input.value)});`];
    }
    case "fill_credential": {
      const field = input.field === "password" ? "PASSWORD" : "USERNAME";
      const name = `DETECTLINE_ACCOUNT_${envName(str(input.account))}_${field}`;
      if (!ctx.env.some((e) => e.name === name)) {
        ctx.env.push({
          name,
          what: `${field.toLowerCase()} of test account "${str(input.account)}"`,
        });
      }
      return [`await dl.fill("textbox", ${lit(input.name)}, process.env.${name} ?? "");`];
    }
    case "hover":
      return [`await dl.hover(${lit(input.role)}, ${lit(input.name)});`];
    case "select_option":
      return [`await dl.selectOption(${lit(input.name)}, ${lit(input.option)});`];
    case "press_key": {
      const raw = str(input.key).trim();
      const key = raw === " " ? "Space" : raw;
      if (!ALLOWED_KEYS.has(key)) return [comment(`Step ${n}: unsupported key; skipped.`)];
      const dialog = input.on_dialog === "dismiss" ? `, { dialog: "dismiss" }` : "";
      return [`await dl.pressKey(${lit(key)}${dialog});`];
    }
    case "wait_for": {
      const parts: string[] = [];
      if (input.text) parts.push(`text: ${lit(input.text)}`);
      else if (input.role) {
        parts.push(`role: ${lit(input.role)}`);
        if (input.name) parts.push(`name: ${lit(input.name)}`);
      } else return [];
      const ms = Number(input.timeoutMs);
      if (Number.isFinite(ms)) parts.push(`timeoutMs: ${Math.round(ms)}`);
      return [`await dl.waitFor({ ${parts.join(", ")} });`];
    }
    case "assert_text": {
      const negate = input.negate ? `, { negate: true }` : "";
      return [...failedNote, `await dl.assertText(${lit(input.text)}${negate});`];
    }
    case "check_amount": {
      let expected: number;
      try {
        expected = evaluateFormula(str(input.formula));
      } catch {
        return [comment(`Step ${n}: the amount formula could not be read; skipped.`)];
      }
      if (!Number.isFinite(expected)) return [];
      return [
        ...failedNote,
        `await dl.checkAmount(${lit(input.label)}, ${String(expected)}, ${lit(input.formula)});`,
      ];
    }
    case "switch_to_frame":
      return [`await dl.switchToFrame(${lit(input.target)});`];
    case "switch_tab": {
      const tab = Number(input.tab);
      if (!Number.isInteger(tab) || tab < 0) return [];
      return [`await dl.switchTab(${tab});`];
    }
    case "upload_file": {
      const kind = str(input.kind);
      if (!UPLOAD_KINDS.has(kind)) return [];
      return [`await dl.upload(${lit(input.role)}, ${lit(input.name)}, ${lit(kind)});`];
    }
    case "look":
      return [
        comment(
          "Detectline looked at a screenshot here. Visual findings are not checked by this file.",
        ),
      ];
    case "get_test_card":
      return [
        comment(
          `Detectline took a sandbox test card here; masked card fields below read DETECTLINE_FILL_* variables.`,
        ),
      ];
    case "get_otp":
      return [
        comment(
          `Detectline took a sandbox one-time code here; the code field below reads a DETECTLINE_FILL_* variable.`,
        ),
      ];
    default:
      // finish and unknown tools: not written as actions
      return [];
  }
}

const KNOWN_ACTIONS = new Set([
  "goto",
  "click",
  "fill",
  "fill_credential",
  "hover",
  "select_option",
  "press_key",
  "wait_for",
  "assert_text",
  "check_amount",
  "switch_to_frame",
  "switch_tab",
  "upload_file",
  "look",
  "get_test_card",
  "get_otp",
  "finish",
  "error",
  "timeout",
  "max_steps",
  "repeating_checks",
]);
/** Tool name shown in a comment: an unknown name doesn't even go into a comment. */
const safeAction = (a: string) => (KNOWN_ACTIONS.has(a) ? a : "step");

/** Builds a Playwright test file from a test's steps. */
export function buildReproSpec(input: ReproInput): ReproSpec {
  const ctx: Ctx = { input, env: [] };
  const device = REPRO_DEVICE_CONTEXTS[input.device ?? "desktop"] ?? REPRO_DEVICE_CONTEXTS.desktop;
  const browser = REPRO_DEVICE_BROWSER[input.device ?? "desktop"];
  const body = [...input.steps].sort((a, b) => a.index - b.index).flatMap((s) => stepLines(s, ctx));
  const failedChecks = input.steps.filter((s) => !s.ok && CHECK_TOOLS.has(s.action)).length;
  const shortId = input.runId.replace(/[^0-9a-f]/gi, "").slice(0, 8) || "run";
  const filename = `detectline-${shortId}.spec.ts`;

  const header = [
    "// @ts-nocheck",
    comment(`Detectline repro for run ${input.runId}`),
    comment(
      `Flow: ${input.flowName} · result: ${input.status}${input.device ? ` · device: ${input.device}` : ""}`,
    ),
    ...(input.prNumber ? [comment(`Pull request #${input.prNumber}: ${input.prTitle ?? ""}`)] : []),
    ...(input.summary ? [comment(`Detectline said: ${input.summary}`, 600)] : []),
    "//",
    failedChecks > 0
      ? comment(
          failedChecks === 1
            ? "1 check failed during the run. It is marked below; this test fails there until the problem is fixed."
            : `${failedChecks} checks failed during the run. They are marked below; this test fails there until the problems are fixed.`,
        )
      : comment("Every check passed during the run: you can keep this file as a regression test."),
    "//",
    "// Run it:",
    "//   npm i -D @playwright/test && npx playwright install chromium",
    `//   BASE_URL=http://localhost:3000 npx playwright test ${filename}`,
    comment(`Without BASE_URL it runs against the preview Detectline tested: ${input.baseUrl}`),
    "//",
    "// Environment variables (only if the steps below need them):",
    "//   VERCEL_AUTOMATION_BYPASS_SECRET  for a protected Vercel preview",
    // comment() drops leading whitespace; indentation is added separately
    ...ctx.env.map((e) => `//   ${comment(`${e.name}  ${e.what}`).slice(3)}`),
  ];

  const content = [
    ...header,
    "",
    'import { test, expect } from "@playwright/test";',
    "",
    `const BASE_URL = process.env.BASE_URL || ${lit(input.baseUrl)};`,
    "",
    `test.use({ ${browser ? `browserName: ${lit(browser)}, ` : ""}...${JSON.stringify(device)}, locale: "en-US" });`,
    "",
    `test(${lit(`Detectline: ${input.flowName}`)}, async ({ page }) => {`,
    "  test.setTimeout(300_000);",
    "  const dl = await detectline(page, { baseUrl: BASE_URL });",
    "  await dl.goto(BASE_URL);",
    ...body.map((l) => `  ${l}`),
    "  await dl.reportSiteErrors();",
    "});",
    "",
    REPRO_HELPERS_SOURCE,
  ].join("\n");

  return { filename, content };
}
