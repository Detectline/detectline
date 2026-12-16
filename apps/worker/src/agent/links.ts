/**
 * No external links in the PR comment: the model writes the summary and step texts from what it saw on the
 * page. If a malicious page tricks the agent ("go to this address to fix it"), a clickable link could
 * appear in the PR comment, on the test page or in a Slack notification as if Detectline said it. In the
 * result going to the customer (RunResult), addresses other than the preview and the test accounts' sign-in
 * addresses are made unclickable: `https://evil.com/x` → `hxxps://evil[.]com/x`. It stays readable, and
 * GitHub and Slack don't link it.
 *
 * The training trace doesn't change: the trace sees what the model wrote (agent/loop.ts → endRun only
 * converts the result). The decision is deterministic.
 */
import type { StepResult } from "@detectline/shared";

// Forms GitHub links automatically: addresses with a scheme and addresses starting with "www."
const URL_RE = /\b(?:https?:\/\/|www\.)[^\s<>"'`)\]]+/gi;
// Markdown link: [text](address). Even with the address converted it shouldn't stay a relative link
const MD_LINK_RE = /\]\s*\(/g;

function hostOf(raw: string): string | null {
  try {
    return new URL(/^https?:\/\//i.test(raw) ? raw : `http://${raw}`).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/** Allowed hosts: the run's preview address and the test accounts' sign-in addresses. */
export function linkHosts(urls: Array<string | undefined>): string[] {
  return [...new Set(urls.map((u) => (u ? hostOf(u) : null)).filter((h): h is string => !!h))];
}

/** Makes disallowed addresses in the text unclickable. */
export function defangLinks(text: string, allowedHosts: readonly string[]): string {
  if (!text) return text;
  const allowed = new Set(allowedHosts.map((h) => h.toLowerCase()));
  const out = text.replace(URL_RE, (raw) => {
    const host = hostOf(raw);
    if (host && allowed.has(host)) return raw;
    // The scheme and dots are broken; the path stays as is (readable)
    const schemeEnd = raw.indexOf("://");
    const scheme =
      schemeEnd >= 0 ? raw.slice(0, schemeEnd).toLowerCase().replace(/t/g, "x") + "://" : "";
    const rest = schemeEnd >= 0 ? raw.slice(schemeEnd + 3) : raw;
    const slash = rest.search(/[/?#]/);
    const hostPart = slash >= 0 ? rest.slice(0, slash) : rest;
    const path = slash >= 0 ? rest.slice(slash) : "";
    return `${scheme}${hostPart.replace(/\./g, "[.]")}${path}`;
  });
  return out === text ? text : out.replace(MD_LINK_RE, "] (");
}

const FINISH_TEXT_KEYS = ["summary", "pr_change"] as const;

/** A copy of the step's customer-visible texts (result text and finish summary), converted. */
export function defangStep(step: StepResult, allowedHosts: readonly string[]): StepResult {
  const detail = defangLinks(step.detail, allowedHosts);
  let input: StepResult["input"] = step.input;
  if (step.action === "finish" && input) {
    for (const key of FINISH_TEXT_KEYS) {
      const v: unknown = input[key];
      if (typeof v !== "string") continue;
      const d = defangLinks(v, allowedHosts);
      if (d !== v) input = { ...input, [key]: d };
    }
  }
  return detail === step.detail && input === step.input ? step : { ...step, detail, input };
}
