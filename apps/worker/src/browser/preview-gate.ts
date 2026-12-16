/**
 * Access headers for a protected preview (Vercel, Cloudflare Access) only go to the preview's own
 * address; they aren't carried to another site on redirect.
 *
 * Why the header isn't added to the request directly: headers added with route.continue are also sent by
 * the browser (and Playwright) to the redirected address, and the redirected request doesn't hit the route again.
 *
 * Instead:
 * 1. If the gate's cookie isn't there yet, the request is sent from the worker with the header, without
 *    following redirects (route.fetch; with the browser's cookie jar and the egress proxy). The provider leaves a cookie.
 * 2. With the cookie, the browser sends the request itself without the header: the browser only sends
 *    the cookie to that address anyway.
 * 3. If the provider leaves no cookie, every request goes the first way: the response is given to the
 *    page as is, and on a redirect the next address is checked again.
 */
import type { APIResponse, BrowserContext, Route } from "playwright";

/** An access layer: the headers to send and the name of the cookie the provider leaves. */
export interface PreviewGate {
  cookie: string;
  headers: Record<string, string>;
}

const MAX_HOPS = 10;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/** A page that makes the browser do the redirect: the new request hits the route and is checked again. */
function redirectPage(url: string): string {
  const target = JSON.stringify(url).replace(/</g, "\\u003c");
  return `<!doctype html><script>location.replace(${target})</script>`;
}

export class PreviewGates {
  constructor(
    private readonly context: BrowserContext,
    private readonly origin: string,
    private readonly gates: readonly PreviewGate[],
    /** SSRF check (session.ts): redirected addresses go through it too */
    private readonly isAllowed: (hostname: string) => Promise<boolean>,
  ) {}

  /** Headers of gates that don't have their cookie yet. */
  private async missingHeaders(url: string): Promise<Record<string, string>> {
    const names = new Set((await this.context.cookies(url)).map((c) => c.name));
    const out: Record<string, string> = {};
    for (const gate of this.gates) if (!names.has(gate.cookie)) Object.assign(out, gate.headers);
    return out;
  }

  /** true if it took over the request; false if the caller continues it as is. */
  async handle(route: Route): Promise<boolean> {
    const request = route.request();
    if (this.gates.length === 0 || new URL(request.url()).origin !== this.origin) return false;
    let gate = await this.missingHeaders(request.url());
    if (Object.keys(gate).length === 0) return false;

    const own = { ...request.headers() };
    // Cookies are added from the jar: if carried by hand they'd go to the redirected site too
    delete own.cookie;
    let url = request.url();
    let method = request.method();
    let crossOrigin = false;
    for (let hop = 0; hop < MAX_HOPS; hop += 1) {
      let response: APIResponse;
      try {
        response = await route.fetch({
          url,
          method,
          // The page's own headers come first (not overridden)
          headers: crossOrigin ? own : { ...gate, ...own },
          maxRedirects: 0,
        });
      } catch {
        await route.abort("failed").catch(() => {});
        return true;
      }
      gate = await this.missingHeaders(request.url());
      const safe = request.method() === "GET" || request.method() === "HEAD";
      // The cookie arrived: the browser sends the request itself (streaming, cache and redirects work naturally)
      if (safe && Object.keys(gate).length === 0) return false;

      const location = response.headers()["location"];
      if (!REDIRECTS.has(response.status()) || !location) {
        await route.fulfill({ response });
        return true;
      }
      const next = new URL(location, url);
      if (request.isNavigationRequest()) {
        // The address bar must change too: the browser does the redirect
        await route.fulfill({
          status: 200,
          contentType: "text/html; charset=utf-8",
          body: redirectPage(next.toString()),
        });
        return true;
      }
      const web = next.protocol === "http:" || next.protocol === "https:";
      if (!web || !(await this.isAllowed(next.hostname))) {
        await route.abort("blockedbyclient");
        return true;
      }
      if (next.origin !== new URL(url).origin) delete own.authorization;
      // Once a chain leaves for another site, the header is never added again
      crossOrigin ||= next.origin !== this.origin;
      if (response.status() === 303 || (response.status() < 303 && method === "POST")) {
        method = "GET";
      }
      url = next.toString();
    }
    await route.abort("failed");
    return true;
  }
}
