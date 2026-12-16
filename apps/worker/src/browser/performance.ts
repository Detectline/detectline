/**
 * Page performance: the first load of every page the agent visits (path without query) is measured.
 * Not shown to the model; goes to the report with RunResult.performance, and the api does the comparison.
 *
 * - Weight and request count come from Playwright's network events: each request's actually downloaded
 *   (compressed) body size. The browser's own measurement often gives 0 for files from other origins;
 *   network events don't. These are stable: the same page measures the same every time.
 * - LCP, FCP, CLS and long tasks (a TBT approximation) come from a small script added to the page;
 *   navigation timings (TTFB, DOMContentLoaded, load) from the browser's navigation entry. These fluctuate.
 * - Long tasks: a task running very early while the page is first parsed can be missed if it comes before
 *   the browser starts observing (especially on a loaded machine). So TBT is also one of the noisy
 *   measurements; a comparison shouldn't rest on a single run.
 * - The agent's first click/key is recorded (firstInputMs): LCP stops at the first input, shifts after the
 *   click don't count toward CLS and TBT is summed up to the first input too.
 * - A path opened a second time isn't measured (not comparable because of the browser cache); only the
 *   tested site's own pages are measured (not payment provider pages).
 *
 * Measuring never breaks the run: every step swallows errors (fail-open).
 */
import type { BrowserContext, Page, Request } from "playwright";
import { PagePerformance } from "@detectline/shared";

const MAX_PAGES = 30;
const MAX_LARGEST = 5;
/** Names of the measurement object in the page and the function reporting to the worker (so they don't clash with site code). */
const STATE_KEY = "__detectlinePerf_v1";
const REPORT_BINDING = "__detectlinePerfReport_v1";

type ByteKind = "document" | "script" | "stylesheet" | "image" | "font" | "other";

/**
 * The measurement script added to every document. Given as plain text: the `__name` helper tsx adds
 * isn't defined in the browser. Runs only in the main frame; doesn't touch the DOM.
 */
export const PERF_INIT_SCRIPT = `(() => {
  if (window !== window.top) return;
  const state = { lcp: undefined, fcp: undefined, cls: 0, tbt: 0, firstInput: undefined };
  try {
    Object.defineProperty(window, ${JSON.stringify(STATE_KEY)}, { value: state, enumerable: false });
  } catch (e) {
    return;
  }
  // The browser may delay observer callbacks (under load); entries not yet delivered are processed with
  // takeRecords() before reading, so the result doesn't depend on timing
  const observers = [];
  const observe = (type, onEntry) => {
    try {
      const o = new PerformanceObserver((list) => list.getEntries().forEach(onEntry));
      o.observe({ type, buffered: true });
      observers.push({ o, onEntry });
    } catch (e) {}
  };
  const flush = () => {
    for (const { o, onEntry } of observers) {
      try {
        o.takeRecords().forEach(onEntry);
      } catch (e) {}
    }
  };
  observe("paint", (e) => {
    if (e.name === "first-contentful-paint") state.fcp = e.startTime;
  });
  observe("largest-contentful-paint", (e) => {
    if (state.firstInput === undefined || e.startTime < state.firstInput) state.lcp = e.startTime;
  });
  // CLS: the worst session window (< 1 s between shifts, window < 5 s)
  let windowValue = 0;
  let windowStart = 0;
  let windowLast = 0;
  observe("layout-shift", (e) => {
    if (e.hadRecentInput) return;
    if (windowValue > 0 && e.startTime - windowLast < 1000 && e.startTime - windowStart < 5000) {
      windowValue += e.value;
    } else {
      windowValue = e.value;
      windowStart = e.startTime;
    }
    windowLast = e.startTime;
    if (windowValue > state.cls) state.cls = windowValue;
  });
  observe("longtask", (e) => {
    if (state.firstInput === undefined || e.startTime < state.firstInput) {
      state.tbt += Math.max(0, e.duration - 50);
    }
  });
  // The document's current measurement; timeOrigin identifies the document (a second visit to the same path is a separate document)
  state.read = () => {
    flush();
    const nav = performance.getEntriesByType("navigation")[0];
    return {
      docId: performance.timeOrigin,
      href: location.href,
      lcp: state.lcp,
      fcp: state.fcp,
      cls: state.cls,
      tbt: state.tbt,
      firstInput: state.firstInput,
      ttfb: nav ? nav.responseStart : undefined,
      dcl: nav ? nav.domContentLoadedEventEnd : undefined,
      load: nav ? nav.loadEventEnd : undefined,
    };
  };
  // The agent's click can change the page right away: the measurement is reported to the worker at that
  // moment and when leaving the page (LCP is final at the first input anyway)
  const report = () => {
    try {
      const send = window[${JSON.stringify(REPORT_BINDING)}];
      if (typeof send === "function") send(state.read());
    } catch (e) {}
  };
  const onInput = () => {
    if (state.firstInput !== undefined) return;
    flush();
    state.firstInput = performance.now();
    report();
  };
  addEventListener("pointerdown", onInput, { capture: true, passive: true });
  addEventListener("keydown", onInput, { capture: true, passive: true });
  addEventListener("pagehide", report, { capture: true });
})();`;

const READ_EXPRESSION = `(() => {
  const s = window[${JSON.stringify(STATE_KEY)}];
  return s && typeof s.read === "function" ? s.read() : null;
})()`;

interface Sample {
  docId: number;
  href: string;
  lcp?: number;
  fcp?: number;
  cls?: number;
  tbt?: number;
  firstInput?: number;
  ttfb?: number;
  dcl?: number;
  load?: number;
}

interface Entry {
  page: Page;
  path: string;
  /** The measured document's id (from the first measurement read). */
  docId?: number;
  status?: number;
  requests: number;
  bytes: Record<ByteKind, number> & { thirdParty: number };
  files: Array<{ url: string; type: string; bytes: number }>;
  sample?: Sample;
}

function kindOf(resourceType: string): ByteKind {
  switch (resourceType) {
    case "document":
    case "script":
    case "stylesheet":
    case "image":
    case "font":
      return resourceType;
    default:
      return "other";
  }
}

const pathOf = (url: string) => {
  try {
    return new URL(url).pathname.slice(0, 200) || "/";
  } catch {
    return "/";
  }
};

/** A positive, finite duration (ms, rounded to an integer); undefined otherwise. 0 means "hasn't happened yet". */
const ms = (v: unknown) =>
  typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : undefined;

export interface PerformanceWatcher {
  /** Reads the page's current measurement (after each agent step). Doesn't throw. */
  sample(page: Page): Promise<void>;
  /** End of run: pending measurements complete, returns results per page. */
  results(activePage: Page, scrub: (s: string) => string): Promise<PagePerformance[]>;
}

export async function watchPerformance(
  context: BrowserContext,
  siteUrl: string,
): Promise<PerformanceWatcher> {
  const siteOrigin = new URL(siteUrl).origin;
  const entries: Entry[] = [];
  const seenPaths = new Set<string>();
  /** The measurement of each tab's current document (null: not measured). */
  const current = new Map<Page, Entry | null>();
  const owner = new WeakMap<Request, Entry | null>();
  const pending = new Set<Promise<void>>();

  /**
   * Saves the measurement: only from the document of this page's first load. On the first read the
   * document id is bound only if the measured document is still the tab's current document.
   */
  const accept = (page: Page, data: Sample | null) => {
    if (!data || typeof data.href !== "string") return;
    const entry = entries.find((e) => e.page === page && e.path === pathOf(data.href));
    if (!entry) return;
    if (entry.docId === undefined) {
      if (current.get(page) !== entry) return;
      entry.docId = data.docId;
    }
    if (entry.docId === data.docId) entry.sample = data;
  };

  await context
    .exposeBinding(REPORT_BINDING, (source, data: Sample) => accept(source.page, data))
    .catch(() => {});
  await context.addInitScript({ content: PERF_INIT_SCRIPT }).catch(() => {});

  context.on("request", (req) => {
    let page: Page | null = null;
    try {
      page = req.frame().page();
    } catch {
      return; // frameless requests like service workers
    }
    if (req.isNavigationRequest() && req.frame() === page.mainFrame()) {
      // Intermediate steps of a redirect chain aren't measured: the document loads at the final address
      const from = req.redirectedFrom();
      const previous = from ? owner.get(from) : null;
      if (previous) {
        entries.splice(entries.indexOf(previous), 1);
        seenPaths.delete(previous.path);
      }
      const path = pathOf(req.url());
      // Its previous load was an error page or never arrived (like an opening attempt before the preview was
      // ready): not comparable, this load replaces it
      const failed = entries.find((e) => e.path === path && (!e.status || e.status >= 400));
      if (failed) {
        entries.splice(entries.indexOf(failed), 1);
        seenPaths.delete(path);
      }
      let sameOrigin = false;
      try {
        sameOrigin = new URL(req.url()).origin === siteOrigin;
      } catch {}
      if (sameOrigin && !seenPaths.has(path) && entries.length < MAX_PAGES) {
        const entry: Entry = {
          page,
          path,
          requests: 0,
          bytes: {
            document: 0,
            script: 0,
            stylesheet: 0,
            image: 0,
            font: 0,
            other: 0,
            thirdParty: 0,
          },
          files: [],
        };
        entries.push(entry);
        seenPaths.add(path);
        current.set(page, entry);
      } else {
        current.set(page, null);
      }
    }
    owner.set(req, current.get(page) ?? null);
  });

  context.on("requestfinished", (req) => {
    const entry = owner.get(req);
    if (!entry) return;
    const work = (async () => {
      const sizes = await req.sizes().catch(() => null);
      if (!sizes) return;
      const size = Math.max(0, sizes.responseBodySize);
      const kind = kindOf(req.resourceType());
      let url: URL | null = null;
      try {
        url = new URL(req.url());
      } catch {}
      const thirdParty = url !== null && url.origin !== siteOrigin;
      entry.requests += 1;
      entry.bytes[kind] += size;
      if (thirdParty) entry.bytes.thirdParty += size;
      if (url && url.protocol !== "data:") {
        entry.files.push({
          url: (thirdParty ? `${url.origin}${url.pathname}` : url.pathname).slice(0, 300),
          type: kind,
          bytes: size,
        });
      }
      if (req.isNavigationRequest() && kind === "document" && !entry.status) {
        const res = await req.response().catch(() => null);
        if (res) entry.status = res.status();
      }
    })().catch(() => {});
    pending.add(work);
    void work.finally(() => pending.delete(work));
  });

  const sample = async (page: Page) => {
    if (!current.get(page) || page.isClosed()) return;
    accept(page, (await page.evaluate(READ_EXPRESSION).catch(() => null)) as Sample | null);
  };

  return {
    sample,
    results: async (activePage, scrub) => {
      await sample(activePage).catch(() => {});
      await Promise.allSettled([...pending]);
      const out = entries.map((e): PagePerformance => {
        const s = e.sample;
        const total = (Object.keys(e.bytes) as Array<keyof Entry["bytes"]>)
          .filter((k) => k !== "thirdParty")
          .reduce((sum, k) => sum + e.bytes[k], 0);
        const cls = typeof s?.cls === "number" && Number.isFinite(s.cls) ? s.cls : undefined;
        const tbt = typeof s?.tbt === "number" && Number.isFinite(s.tbt) ? s.tbt : undefined;
        return {
          path: scrub(e.path).slice(0, 200),
          ...(e.status ? { status: e.status } : {}),
          requests: e.requests,
          bytes: { total, ...e.bytes },
          largest: [...e.files]
            .sort((a, b) => b.bytes - a.bytes)
            .slice(0, MAX_LARGEST)
            .map((f) => ({ ...f, url: scrub(f.url).slice(0, 300) })),
          ...(ms(s?.ttfb) !== undefined ? { ttfbMs: ms(s?.ttfb) } : {}),
          ...(ms(s?.dcl) !== undefined ? { domContentLoadedMs: ms(s?.dcl) } : {}),
          ...(ms(s?.load) !== undefined ? { loadMs: ms(s?.load) } : {}),
          ...(ms(s?.fcp) !== undefined ? { fcpMs: ms(s?.fcp) } : {}),
          ...(ms(s?.lcp) !== undefined ? { lcpMs: ms(s?.lcp) } : {}),
          ...(cls !== undefined ? { cls: Math.round(cls * 10_000) / 10_000 } : {}),
          ...(tbt !== undefined ? { tbtMs: Math.round(tbt) } : {}),
          ...(ms(s?.firstInput) !== undefined ? { firstInputMs: ms(s?.firstInput) } : {}),
        };
      });
      // The api validates the result against the schema: a single nonconforming measurement shouldn't get the whole result rejected
      return out.filter((p) => PagePerformance.safeParse(p).success);
    },
  };
}
