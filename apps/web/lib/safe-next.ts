/**
 * The address to return to after sign-in. Only a path on our own site is accepted
 * ("/account", "/api/github/callback?..."); "//evil.com" or full URLs are rejected.
 *
 * A text check isn't enough: browsers strip tabs and line breaks from URLs and treat backslashes as
 * slashes, so "/<TAB>/evil.com" or "/\evil.com" becomes https://evil.com. So the address is resolved
 * with the browser's URL parser and accepted only if the origin didn't change.
 */
const BASE = "https://detectline.invalid";

export function safeNext(value: string | string[] | undefined | null): string | null {
  const v = Array.isArray(value) ? value[0] : value;
  if (!v || !v.startsWith("/")) return null;
  // Never accept an address with control characters
  if (/[\u0000-\u001f\u007f]/.test(v)) return null;
  let url: URL;
  try {
    url = new URL(v, BASE);
  } catch {
    return null;
  }
  if (url.origin !== BASE) return null;
  return url.pathname + url.search + url.hash;
}
