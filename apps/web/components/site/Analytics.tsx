/**
 * Cloudflare Web Analytics: a cookie-free visit counter. Cloudflare's automatic injection was
 * blocked by the CSP (it has no nonce); here it's added with the request's nonce, so 'strict-dynamic'
 * allows it. Beacons go to cloudflareinsights.com (middleware.ts, connect-src).
 *
 * Runs only in production and on public pages: dashboard, account and invitation page URLs
 * (test and project ids) are never sent out.
 */
// Off unless CF_ANALYTICS_TOKEN is set (the site token from Cloudflare Web Analytics)
const TOKEN = process.env.CF_ANALYTICS_TOKEN ?? "";

const PRIVATE = [
  "/dashboard",
  "/account",
  "/invite",
  "/github",
  "/two-factor",
  "/reset-password",
  "/forgot-password",
];

export function isPublicPath(pathname: string): boolean {
  return !PRIVATE.some((p) => pathname === p || pathname.startsWith(`${p}/`));
}

export function Analytics({ nonce, pathname }: { nonce?: string; pathname: string }) {
  if (process.env.NODE_ENV !== "production" || !TOKEN || !isPublicPath(pathname)) return null;
  return (
    <script
      defer
      nonce={nonce}
      src="https://static.cloudflareinsights.com/beacon.min.js"
      data-cf-beacon={JSON.stringify({ token: TOKEN, spa: false })}
    />
  );
}
