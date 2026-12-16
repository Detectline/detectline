/**
 * Admin panel: server-side requests to the api (with the cookie, the client's IP and the secret key).
 * Protection lives in the api (admin/guard.ts); this only forwards.
 */
import { upstreamHeaders } from "./upstream";

const API_URL = process.env.API_URL ?? "http://localhost:4000";

/** The panel's secret key (/admin/<key>). No panel unless it's at least 32 characters. */
export function adminKeyMatches(key: string): boolean {
  const expected = process.env.ADMIN_URL_KEY ?? "";
  if (expected.length < 32 || key.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < key.length; i++) diff |= key.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

export async function adminGet<T>(
  path: string,
  key: string,
): Promise<{ status: number; data: T | null }> {
  const headers = await upstreamHeaders();
  if (!headers) return { status: 404, data: null };
  try {
    const res = await fetch(`${API_URL}${path}`, {
      headers: { ...headers, "x-admin-key": key },
      cache: "no-store",
    });
    return { status: res.status, data: res.ok ? ((await res.json()) as T) : null };
  } catch {
    return { status: 503, data: null };
  }
}
