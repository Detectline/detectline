/** Broken data seen on pages during the run (browser/broken-data.ts); only written to the trace. */
import type { BrokenDataFinding } from "@detectline/shared";
import type { BrokenData } from "../browser/broken-data";

const MAX_RUN_FINDINGS = 20;

const pathOf = (url: string): string => {
  try {
    return new URL(url).pathname;
  } catch {
    return url.split(/[?#]/)[0] ?? url;
  }
};

/** All texts in the tool input. */
function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (value && typeof value === "object") return Object.values(value).flatMap(strings);
  return [];
}

export class BrokenDataFindings {
  private readonly findings = new Map<string, BrokenDataFinding>();

  /** `calls`: the calls the agent made in the run; text it typed that shows on the page isn't a finding. */
  constructor(private readonly calls: () => readonly { tool: string; input: unknown }[]) {}

  record(url: string, step: number, found: BrokenData[]): void {
    if (found.length === 0) return;
    const typed = this.calls()
      .filter((c) => c.tool === "fill" || c.tool === "goto")
      .flatMap((c) => strings(c.input));
    const path = pathOf(url);
    for (const f of found) {
      const key = `${f.kind}:${path}:${f.text}`;
      if (this.findings.has(key) || this.findings.size >= MAX_RUN_FINDINGS) continue;
      if (typed.some((t) => t.includes(f.token))) continue;
      this.findings.set(key, { kind: f.kind, text: f.text, path, step });
    }
  }

  all(): BrokenDataFinding[] {
    return [...this.findings.values()];
  }
}
