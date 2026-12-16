/**
 * Reading the session in Server Components: forwards the incoming cookie (and the client's IP) to
 * the api's GET /api/auth/get-session endpoint.
 */
import { cache } from "react";
import { upstreamHeaders } from "./upstream";

const API_URL = process.env.API_URL ?? "http://localhost:4000";

export interface SessionUser {
  id: string;
  name: string;
  email: string;
  emailVerified: boolean;
  twoFactorEnabled?: boolean | null;
  twoFactorMethod?: string | null;
}

// The layout and the page both ask in the same render: one request per render
export const getSession = cache(async (): Promise<{ user: SessionUser } | null> => {
  const headers = await upstreamHeaders();
  if (!headers) return null;

  try {
    const res = await fetch(`${API_URL}/api/auth/get-session`, { headers, cache: "no-store" });
    if (!res.ok) return null;
    return (await res.json()) as { user: SessionUser } | null;
  } catch {
    return null;
  }
});
