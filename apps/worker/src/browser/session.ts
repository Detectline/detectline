/**
 * Browser session (Playwright Chromium).
 *
 * - openSession: opens a clean browser for each run; checks every request the page makes against
 *   SSRF (private networks, localhost and cloud metadata addresses are blocked).
 * - snapshot: gives the page's accessibility tree as text; the agent "sees" the page with it (not a
 *   screenshot).
 * - captureMaskedScreenshot: takes a screenshot with fields like cards and passwords covered.
 * - Access credentials for protected previews only go to the preview address
 *   (SessionOptions.previewAccess, preview-gate.ts).
 * - The run opens with a device profile (desktop or a mobile phone, browser/devices.ts).
 * - If asked, the run is recorded to video from start to finish (SessionOptions.recordVideoDir);
 *   sensitive fields are covered on every page and iframe (field-mask.ts).
 */
import {
  chromium,
  webkit,
  type Browser,
  type BrowserContext,
  type Frame,
  type Page,
} from "playwright";
import { isIP } from "node:net";
import { assertPublicHost, isPrivateIp } from "@detectline/shared/net";
import { env } from "../env";
import { refView } from "./aria-refs";
import { browserEnv } from "./browser-env";
import { DEVICE_PROFILES, type DeviceProfile } from "./devices";
import { startEgressProxy, type EgressProxyOptions } from "./egress-proxy";
import { installFieldMask, screenshotMasks } from "./field-mask";
import { DEFAULT_LOCALE } from "./locale";
import { PreviewGates, type PreviewGate } from "./preview-gate";
import {
  brokenImagesLine,
  findBrokenImages,
  findHiddenTexts,
  visibilityLine,
  type HiddenText,
} from "./visibility";

export interface BrowserSession {
  browser: Browser;
  page: Page;
  /** Closes the tab and browser; with video recording on, the file is written to disk now. */
  close(): Promise<void>;
  /** The video file's path if recording is on. The file is complete only after close(). */
  videoPath(): Promise<string | undefined>;
}

/** Opens a new browser and tab. close() must be called when the run ends. */
export interface SessionOptions {
  /**
   * Access credentials for a protected preview (access.ts → previewSessionOptions): they only go to
   * the preview's own address and aren't carried to another site on redirect. Vercel and Cloudflare
   * Access via preview-gate.ts; Basic auth via the browser's own password prompt (bound to the address).
   */
  previewAccess?: {
    origin: string;
    gates: PreviewGate[];
    basicAuth?: { username: string; password: string };
  };
  /** Device profile (default desktop 1280x800). */
  device?: DeviceProfile;
  /** The browser's language (worker default) and time zone (the server's by default); locale.ts. */
  locale?: string;
  timezoneId?: string;
  /** If set, the run is recorded to this directory as WebM (sensitive fields masked). */
  recordVideoDir?: string;
  /** Tests only: the proxy's resolver and private address check are stubbed. */
  egress?: Pick<EgressProxyOptions, "lookup" | "isPrivate">;
}

export async function openSession(
  headless: boolean,
  options: SessionOptions = {},
): Promise<BrowserSession> {
  // All traffic (HTTP, HTTPS, WebSocket) leaves through the proxy in the worker: the name is resolved
  // once and the connection opens to the verified IP (DNS rebinding and WebSocket holes; egress-proxy.ts).
  const proxy = await startEgressProxy({
    allowPrivate: env.allowPrivateTargets,
    ...options.egress,
  });
  let browser: Browser;
  try {
    browser =
      (options.device ?? DEVICE_PROFILES.desktop).browser === "webkit"
        ? // iPhone: Safari's engine. No Chromium flags; WebRTC is turned off below
          await webkit.launch({ headless, env: browserEnv(), proxy: { server: proxy.url } })
        : await chromium.launch({
            headless,
            env: browserEnv(),
            // "<-loopback>": Chromium opens localhost without the proxy by default; route it through the proxy too
            proxy: { server: proxy.url, bypass: "<-loopback>" },
            args: [
              // So WebRTC can't bypass the proxy over UDP
              "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
              "--dns-prefetch-disable",
            ],
          });
  } catch (err) {
    await proxy.close();
    throw err;
  }
  const context = await browser.newContext({
    ...(options.device ?? DEVICE_PROFILES.desktop).context,
    locale: options.locale ?? DEFAULT_LOCALE,
    // The test doesn't look at downloaded files; an unbounded download could fill the worker's disk
    acceptDownloads: false,
    ...(options.timezoneId ? { timezoneId: options.timezoneId } : {}),
    // The password is only given when the preview's own address asks (401), and only to it
    ...(options.previewAccess?.basicAuth
      ? {
          httpCredentials: {
            ...options.previewAccess.basicAuth,
            origin: options.previewAccess.origin,
          },
        }
      : {}),
    ...(options.recordVideoDir
      ? {
          recordVideo: {
            dir: options.recordVideoDir,
            size: (options.device ?? DEVICE_PROFILES.desktop).viewport,
          },
        }
      : {}),
  });
  await installFieldMask(context, { video: Boolean(options.recordVideoDir) });
  // In WebKit, WebRTC's UDP can bypass the proxy and there's no flag to turn it off:
  // the page never gets RTCPeerConnection (the site's test flow doesn't need it)
  if ((options.device ?? DEVICE_PROFILES.desktop).browser === "webkit") {
    await context.addInitScript(
      "for (const k of ['RTCPeerConnection','webkitRTCPeerConnection','RTCDataChannel']) { try { delete window[k]; Object.defineProperty(window, k, { value: undefined }); } catch {} }",
    );
  }

  // Second layer of SSRF protection: every request the page makes (redirects, iframes, fetch, images)
  // is checked by address. Requests to private networks, localhost or metadata addresses are blocked.
  // The real protection is the proxy above: this check resolves the name separately, so on its own
  // it isn't enough against DNS rebinding and doesn't see WebSockets.
  // In local development with ALLOW_PRIVATE_TARGETS=true the check is skipped.
  const egress = options.egress;
  const checkHost = egress
    ? // Tests: the same stub resolver and private address check as the proxy
      async (hostname: string) => {
        const host = hostname.replace(/^\[|\]$/g, "");
        const ips = isIP(host) ? [host] : await (egress.lookup ?? (async () => [host]))(host);
        if (ips.length === 0 || ips.some((ip) => (egress.isPrivate ?? isPrivateIp)(ip))) {
          throw new Error(`Host points to a private network: ${host}`);
        }
      }
    : assertPublicHost;
  const verdicts = new Map<string, Promise<boolean>>();
  const isAllowed = (hostname: string) => {
    if (env.allowPrivateTargets) return Promise.resolve(true);
    let verdict = verdicts.get(hostname);
    if (!verdict) {
      verdict = checkHost(hostname).then(
        () => true,
        () => false,
      );
      verdicts.set(hostname, verdict);
    }
    return verdict;
  };

  const gates = new PreviewGates(
    context,
    options.previewAccess?.origin ?? "",
    options.previewAccess?.gates ?? [],
    isAllowed,
  );

  await context.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.protocol === "data:" || url.protocol === "blob:") return route.continue();
    if (
      (url.protocol === "http:" || url.protocol === "https:") &&
      (await isAllowed(url.hostname))
    ) {
      if (await gates.handle(route)) return;
      return route.continue();
    }
    return route.abort("blockedbyclient");
  });

  const page = await context.newPage();
  // A stuck page shouldn't keep the run waiting forever
  page.setDefaultTimeout(15_000);
  page.setDefaultNavigationTimeout(30_000);
  return {
    browser,
    page,
    // The video is written to disk when the context closes: the context first, then the browser
    close: async () => {
      await context.close().catch(() => {});
      await browser.close().catch(() => {});
      await proxy.close();
    },
    videoPath: async () =>
      (await page
        .video()
        ?.path()
        .catch(() => undefined)) ?? undefined,
  };
}

const MAX_SNAPSHOT_CHARS = 15_000;
// The title and URL are in the page's hands: unbounded they would bloat the view (and the model cost)
const MAX_TITLE_CHARS = 500;
const MAX_URL_CHARS = 2_000;
const capped = (text: string, max: number) =>
  text.length > max ? `${text.slice(0, max)}...(truncated)` : text;

/** The overflow line in the view (the worker's measurement, not the page's text). */
export const LAYOUT_LINE_RE = /^Layout: .*\n/m;

/** Overflow below this many pixels doesn't count (rounding, shadow, border differences). */
const OVERFLOW_TOLERANCE_PX = 8;

/**
 * Does the page overflow the screen horizontally? The most common layout bug on mobile; the browser
 * measures it exactly. If the page content's scrollable width (scrollWidth) exceeds the visible area
 * (clientWidth), there's overflow. null if it can't be measured.
 */
export async function measureOverflow(
  page: Page,
): Promise<{ contentWidth: number; screenWidth: number } | null> {
  try {
    // The expression is passed as text: helpers added by tsx aren't defined in the browser
    const [contentWidth, screenWidth] = (await page.evaluate(
      "[document.documentElement.scrollWidth, document.documentElement.clientWidth]",
    )) as [number, number];
    return contentWidth - screenWidth > OVERFLOW_TOLERANCE_PX
      ? { contentWidth, screenWidth }
      : null;
  } catch {
    return null;
  }
}

/**
 * The page view sent to the model.
 * We send the accessibility tree (text) instead of a screenshot: much cheaper.
 * If an active iframe is selected (switch_to_frame), that iframe's accessibility tree is added too.
 * With `checkOverflow` (mobile), a "Layout:" line is added at the top if the page overflows horizontally.
 * If there's unreadable text (contrast, covered), a "Visibility:" line is added
 * (browser/visibility.ts); `checkVisibility: false` turns it off.
 */
export async function snapshot(
  page: Page,
  activeFrame?: Frame | null,
  opts: {
    checkOverflow?: boolean;
    checkVisibility?: boolean;
    /** Measurement behind the "Visibility:" line (structured); exactly the same list as the line. */
    onHiddenTexts?: (hidden: HiddenText[]) => void;
    /** Measurement behind the "Images:" line: paths of images that failed to load. */
    onBrokenImages?: (paths: string[]) => void;
    /** View with refs (browser/aria-refs.ts); ARIA_REFS_ENABLED if not given. */
    ariaRefs?: boolean;
  } = {},
): Promise<string> {
  const refs = opts.ariaRefs ?? env.ariaRefsEnabled;
  const inFrame = !!activeFrame && !activeFrame.isDetached();
  // Refs belong to the last AI view: if an iframe is selected the tools run there and refs come from
  // there (the page is taken first with the default view; taking it after would reset the iframe refs)
  const aria = refs && !inFrame ? await refView(page) : await page.locator("body").ariaSnapshot();
  let frameSection = "";
  if (activeFrame && inFrame) {
    try {
      const frameAria = refs
        ? await refView(activeFrame)
        : await activeFrame.locator("body").ariaSnapshot();
      frameSection = `\n\n[Active iframe (${activeFrame.url()})]:\n${frameAria}`;
    } catch {
      frameSection = `\n\n[Active iframe (${activeFrame.url()}): not accessible]`;
    }
  }
  const combined = `${aria}${frameSection}`;
  const trimmed =
    combined.length > MAX_SNAPSHOT_CHARS
      ? `${combined.slice(0, MAX_SNAPSHOT_CHARS)}\n...(truncated)`
      : combined;
  const overflow = opts.checkOverflow ? await measureOverflow(page) : null;
  const layout = overflow
    ? `Layout: the page is ${overflow.contentWidth}px wide but the screen is ${overflow.screenWidth}px; users must scroll sideways.\n`
    : "";
  const hidden = opts.checkVisibility === false ? [] : await findHiddenTexts(page);
  opts.onHiddenTexts?.(hidden);
  const visibility = visibilityLine(hidden);
  // Images that failed to load are measured on every view: the agent sees them even without looking at the screen
  const broken = opts.checkVisibility === false ? [] : await findBrokenImages(page);
  opts.onBrokenImages?.(broken);
  const images = brokenImagesLine(broken);
  return `URL: ${capped(page.url(), MAX_URL_CHARS)}\nTitle: ${capped(await page.title(), MAX_TITLE_CHARS)}\n${layout}${visibility}${images}\n${trimmed}`;
}

/**
 * Takes a PNG screenshot on failure (and for the look tool); sensitive inputs like passwords, card
 * numbers, CVCs and OTPs are covered both on the main page and in every attached iframe so they don't
 * leak into the image (field-mask.ts; Playwright `mask` is the second layer).
 * `scale`: "device" is real pixels (sharper on high-density screens), "css" is page pixels.
 */
export async function captureMaskedScreenshot(
  page: Page,
  opts: { scale?: "device" | "css" } = {},
): Promise<Buffer> {
  const mask = await screenshotMasks(page);
  return page.screenshot({
    type: "png",
    mask,
    maskColor: "#000000",
    timeout: 10_000,
    ...(opts.scale ? { scale: opts.scale } : {}),
  });
}
