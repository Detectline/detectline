/**
 * Sign-in methods the sign-in page shows (Server Components): GitHub sign-in is on when the api has
 * GitHub OAuth credentials.
 */
const API_URL = process.env.API_URL ?? "http://localhost:4000";

export async function getAuthConfig(): Promise<{ github: boolean }> {
  try {
    const res = await fetch(`${API_URL}/auth-config`, { cache: "no-store" });
    if (!res.ok) return { github: false };
    return (await res.json()) as { github: boolean };
  } catch {
    return { github: false };
  }
}
