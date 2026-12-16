/**
 * Comparing page performance with previous tests (pure; the database part is in runs/perf.ts).
 *
 * Baseline: the median of the last 5 measurements of the same repository, device and page path on
 * other PRs (earlier commits of the same PR already contain the change and aren't part of the
 * baseline). Only produces warnings; doesn't change the test result.
 *
 * Thresholds (by how stable the measurement is):
 * - Weight (bytes are stable, 1 baseline measurement is enough): total +20% and +200 KB, or scripts +100 KB.
 * - CLS: above 0.1 and +0.05 over the baseline (at least 3 baseline measurements).
 * - LCP / TBT (timings fluctuate, at least 3 baseline measurements): above 2.5 s / 300 ms and 50%
 *   worse than the baseline. If the agent interacted with the page before the LCP threshold
 *   (firstInputMs) LCP may have been cut short: not compared.
 */
import type { PagePerformance, PerfWarning } from "@detectline/shared";

const KB = 1024;
const MB = 1024 * 1024;

export const median = (xs: number[]): number | undefined => {
  if (!xs.length) return undefined;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

export const fmtBytes = (b: number) =>
  b >= MB ? `${(b / MB).toFixed(1)} MB` : `${Math.round(b / KB)} KB`;
const fmtSec = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

const TYPE_LABEL: Record<string, string> = {
  document: "HTML",
  script: "JavaScript",
  stylesheet: "CSS",
  image: "images",
  font: "fonts",
  other: "other files",
};

const fileName = (url: string) => url.split("/").filter(Boolean).at(-1) ?? url;

const values = (base: PagePerformance[], pick: (p: PagePerformance) => number | undefined) =>
  base.map(pick).filter((v): v is number => typeof v === "number");

/** Is LCP reliable: the agent didn't interact with the page before the threshold. */
const lcpUsable = (p: PagePerformance) =>
  p.lcpMs != null && (p.firstInputMs == null || p.firstInputMs >= 2500);

export function comparePage(cur: PagePerformance, base: PagePerformance[]): PerfWarning[] {
  if (!base.length) return [];
  const out: PerfWarning[] = [];
  const path = cur.path;

  // Weight
  const baseTotal = median(values(base, (p) => p.bytes.total))!;
  const grew = cur.bytes.total - baseTotal;
  const baseScript = median(values(base, (p) => p.bytes.script))!;
  const scriptGrew = cur.bytes.script - baseScript;
  if (grew > 200 * KB && cur.bytes.total > baseTotal * 1.2) {
    // The type that grew the most and the largest file not in the baseline
    const types = ["image", "script", "stylesheet", "font", "document", "other"] as const;
    const byType = types
      .map((t) => ({ t, d: cur.bytes[t] - median(values(base, (p) => p.bytes[t]))! }))
      .sort((a, b) => b.d - a.d)[0]!;
    const known = new Set(base.flatMap((p) => p.largest.map((l) => l.url)));
    const newFile = cur.largest
      .filter((l) => !known.has(l.url))
      .sort((a, b) => b.bytes - a.bytes)[0];
    out.push({
      path,
      kind: "weight",
      message:
        `page weight ${fmtBytes(cur.bytes.total)}, up from ${fmtBytes(baseTotal)}` +
        (byType.d > 0 ? ` (+${fmtBytes(byType.d)} ${TYPE_LABEL[byType.t]}` : " (") +
        (newFile
          ? `${byType.d > 0 ? "; " : ""}largest new file ${fileName(newFile.url)} ${fmtBytes(newFile.bytes)})`
          : byType.d > 0
            ? ")"
            : "heavier overall)"),
    });
  } else if (scriptGrew > 100 * KB) {
    out.push({
      path,
      kind: "script",
      message: `+${fmtBytes(scriptGrew)} JavaScript (now ${fmtBytes(cur.bytes.script)}, usually ${fmtBytes(baseScript)})`,
    });
  }

  if (base.length < 3) return out;

  const baseCls = median(values(base, (p) => p.cls));
  if (cur.cls != null && baseCls != null && cur.cls > 0.1 && cur.cls - baseCls >= 0.05) {
    out.push({
      path,
      kind: "cls",
      message: `content moves while loading: layout shift ${cur.cls.toFixed(2)} (usually ${baseCls.toFixed(2)})`,
    });
  }

  const baseLcp = median(values(base.filter(lcpUsable), (p) => p.lcpMs));
  if (lcpUsable(cur) && baseLcp != null && cur.lcpMs! > 2500 && cur.lcpMs! >= baseLcp * 1.5) {
    out.push({
      path,
      kind: "lcp",
      message: `main content appeared after ${fmtSec(cur.lcpMs!)} (usually ${fmtSec(baseLcp)})`,
    });
  }

  const baseTbt = median(values(base, (p) => p.tbtMs));
  if (cur.tbtMs != null && baseTbt != null && cur.tbtMs > 300 && cur.tbtMs >= baseTbt * 1.5) {
    out.push({
      path,
      kind: "tbt",
      message: `page was unresponsive for ${Math.round(cur.tbtMs)} ms while loading (usually ${Math.round(baseTbt)} ms)`,
    });
  }
  return out;
}
