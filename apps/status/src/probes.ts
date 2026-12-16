/** Network probes (status Worker). None of them throw: a failure is the measurement itself. */
import type { Probe } from "./evaluate";

const TIMEOUT_MS = 10_000;
const HEADERS = { "user-agent": "DetectlineStatus/1.0 (+https://status.detectline.ai)" };

/** Did the page respond (2xx/3xx) and how long it took. */
export async function probe(url: string): Promise<Probe> {
  const started = Date.now();
  try {
    const res = await fetch(url, {
      headers: HEADERS,
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    // The body is read so the connection closes; its content doesn't matter
    await res.arrayBuffer().catch(() => undefined);
    return { ok: res.status >= 200 && res.status < 400, ms: Date.now() - started };
  } catch {
    return { ok: false, ms: Date.now() - started };
  }
}

/** Fetches JSON; null if unreachable, not 2xx or not JSON. */
export async function fetchJson(url: string): Promise<unknown | null> {
  try {
    const res = await fetch(url, {
      headers: { ...HEADERS, accept: "application/json" },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}
