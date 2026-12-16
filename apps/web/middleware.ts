/**
 * Content-Security-Policy: a new nonce on every request; only scripts carrying it (Next.js's own
 * scripts and the theme script) and the scripts they load can run ('strict-dynamic'). Even if HTML
 * leaks into a page somehow, no outside script can load, no data can be sent elsewhere (connect-src
 * is only 'self' and Cloudflare Web Analytics) and the site can't be framed by another site.
 *
 * Next.js reads the nonce from the request's CSP header and adds it to its scripts; the theme
 * script takes it from the x-nonce header (app/layout.tsx).
 */
import { NextResponse, type NextRequest } from "next/server";

const dev = process.env.NODE_ENV !== "production";

export function contentSecurityPolicy(nonce: string): string {
  return [
    "default-src 'self'",
    // React Refresh uses eval in development. No 'self': with 'strict-dynamic' the browser ignores
    // it and logs a warning; no browser without nonce support is left.
    `script-src 'nonce-${nonce}' 'strict-dynamic'${dev ? " 'unsafe-eval'" : ""}`,
    // React uses inline styles (style={…}); style injection can't run scripts
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self'",
    // Where Cloudflare Web Analytics sends measurements (components/site/Analytics.tsx)
    "connect-src 'self' https://cloudflareinsights.com",
    "media-src 'self' blob:",
    "frame-src 'none'",
    "frame-ancestors 'none'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    ...(dev ? [] : ["upgrade-insecure-requests"]),
  ].join("; ");
}

export function middleware(req: NextRequest) {
  const nonce = btoa(crypto.randomUUID());
  const csp = contentSecurityPolicy(nonce);
  const headers = new Headers(req.headers);
  headers.set("x-nonce", nonce);
  // Let the layout know which page it's on (analytics only on public pages)
  headers.set("x-pathname", req.nextUrl.pathname);
  headers.set("content-security-policy", csp);
  const res = NextResponse.next({ request: { headers } });
  res.headers.set("content-security-policy", csp);
  // no-transform: Cloudflare doesn't modify pages. Email obfuscation changed addresses in the HTML,
  // so React found output different from what it expected (#418) and the decoding script hit the CSP.
  // Pages carry a new nonce on every request, so they're never cached anyway; Next's value is kept.
  res.headers.set(
    "cache-control",
    "private, no-cache, no-store, max-age=0, must-revalidate, no-transform",
  );
  return res;
}

export const config = {
  matcher: [
    {
      // Pages: everything except requests forwarded to the api, static files, images, the demo store and the README badge
      source:
        "/((?!api/|_next/static|_next/image|favicon.ico|icon.png|brand/|demo-store/|badge/).*)",
      // No need for prefetch requests
      missing: [
        { type: "header", key: "next-router-prefetch" },
        { type: "header", key: "purpose", value: "prefetch" },
      ],
    },
  ],
};
