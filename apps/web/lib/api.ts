/**
 * Requests from Server Components to the api with the session cookie (and the client's IP).
 */
import { upstreamHeaders } from "./upstream";

const API_URL = process.env.API_URL ?? "http://localhost:4000";

export async function apiGet<T>(path: string): Promise<T | null> {
  const headers = await upstreamHeaders();
  if (!headers) return null;
  try {
    const res = await fetch(`${API_URL}${path}`, { headers, cache: "no-store" });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}
