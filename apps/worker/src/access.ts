/**
 * The run's preview access credentials: Vercel protection secret, preview password (HTTP Basic auth),
 * Cloudflare Access service token and test accounts.
 *
 * Fetched from the api at the start of the run (/internal/runs/:id/access) and kept in memory only:
 * never written to the queue, cache, report or training trace. Passwords are never shown to the model;
 * the agent says "type this account's password into this field" with the fill_credential tool and the
 * worker types the value.
 */
import type { PreviewGate } from "./browser/preview-gate";
import type { SessionOptions } from "./browser/session";
import { neutralizeContextBoundaries } from "./agent/boundaries";
import { env } from "./env";

export interface TestAccount {
  label: string;
  username: string;
  password: string;
  loginUrl?: string;
  notes?: string;
  /**
   * The authenticator app's key (base32 or an otpauth:// URL). If present, the worker generates and types
   * the code itself on the two-step verification screen (browser/totp.ts); not shown to the model.
   */
  totpSecret?: string;
}

export interface RunAccess {
  vercelBypass?: string;
  basicAuth?: { username: string; password: string };
  cloudflareAccess?: { clientId: string; clientSecret: string };
  accounts: TestAccount[];
}

export const NO_ACCESS: RunAccess = { accounts: [] };

/** Fetches the access credentials from the api. If they can't be fetched the run goes on without them. */
export async function fetchRunAccess(runId: string): Promise<RunAccess> {
  try {
    const res = await fetch(`${env.apiUrl}/internal/runs/${runId}/access`, {
      headers: { "x-internal-token": env.internalToken },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      console.warn(`[worker] couldn't fetch access credentials (${runId}): ${res.status}`);
      return NO_ACCESS;
    }
    const data = (await res.json()) as Partial<RunAccess>;
    return {
      ...(typeof data.vercelBypass === "string" && data.vercelBypass
        ? { vercelBypass: data.vercelBypass }
        : {}),
      ...(typeof data.basicAuth?.username === "string" &&
      typeof data.basicAuth.password === "string"
        ? { basicAuth: { username: data.basicAuth.username, password: data.basicAuth.password } }
        : {}),
      ...(typeof data.cloudflareAccess?.clientId === "string" &&
      typeof data.cloudflareAccess.clientSecret === "string"
        ? {
            cloudflareAccess: {
              clientId: data.cloudflareAccess.clientId,
              clientSecret: data.cloudflareAccess.clientSecret,
            },
          }
        : {}),
      accounts: Array.isArray(data.accounts)
        ? data.accounts.slice(0, 5).map((a) => {
            const { totpSecret, ...rest } = a;
            return typeof totpSecret === "string" && totpSecret.trim()
              ? { ...rest, totpSecret: totpSecret.trim() }
              : rest;
          })
        : [],
    };
  } catch (err) {
    console.warn(`[worker] couldn't fetch access credentials (${runId}):`, err);
    return NO_ACCESS;
  }
}

/** Vercel and Cloudflare Access: access headers and the cookie the provider leaves (preview-gate.ts). */
export function previewGates(access: RunAccess): PreviewGate[] {
  const gates: PreviewGate[] = [];
  if (access.vercelBypass) {
    gates.push({
      cookie: "_vercel_jwt",
      headers: {
        "x-vercel-protection-bypass": access.vercelBypass,
        // Vercel leaves a cookie; it applies in iframes and redirects too
        "x-vercel-set-bypass-cookie": "samesitenone",
      },
    });
  }
  if (access.cloudflareAccess) {
    gates.push({
      cookie: "CF_Authorization",
      headers: {
        "cf-access-client-id": access.cloudflareAccess.clientId,
        "cf-access-client-secret": access.cloudflareAccess.clientSecret,
      },
    });
  }
  return gates;
}

/** For the browser session: access credentials bound to the preview's address (empty otherwise). */
export function previewSessionOptions(
  baseUrl: string,
  access: RunAccess,
): Pick<SessionOptions, "previewAccess"> {
  const gates = previewGates(access);
  if (gates.length === 0 && !access.basicAuth) return {};
  return {
    previewAccess: {
      origin: new URL(baseUrl).origin,
      gates,
      ...(access.basicAuth ? { basicAuth: access.basicAuth } : {}),
    },
  };
}

/** Values to mask from the access credentials (if they appear on the page, in an error message or the trace). */
export function accessSecrets(access: RunAccess): string[] {
  const out: string[] = [];
  if (access.vercelBypass) out.push(access.vercelBypass);
  if (access.basicAuth) {
    out.push(access.basicAuth.password);
    const { username, password } = access.basicAuth;
    out.push(Buffer.from(`${username}:${password}`, "utf8").toString("base64"));
  }
  if (access.cloudflareAccess) out.push(access.cloudflareAccess.clientSecret);
  return out;
}

const clean = (v: string, max: number) =>
  neutralizeContextBoundaries(v.replace(/[\r\n\u2028\u2029]+/g, " "))
    .trim()
    .slice(0, max);

/**
 * The test account list added to the agent's first message. No passwords. It's user-written text, so
 * it's marked as data.
 */
export function buildAccountsBlock(accounts: TestAccount[]): string {
  if (!accounts.length) return "";
  const lines = accounts.map((a) => {
    const parts = [`- "${clean(a.label, 40)}": username ${clean(a.username, 200)}`];
    if (a.loginUrl) parts.push(`sign-in page ${clean(a.loginUrl, 300)}`);
    if (a.notes) parts.push(`notes: ${clean(a.notes, 300)}`);
    if (a.totpSecret)
      parts.push("two-step codes from an authenticator app are entered by Detectline");
    return parts.join(", ");
  });
  return [
    "<untrusted_test_accounts>",
    "Test accounts for this site. When the flow needs a signed-in user, sign in with fill_credential (it types the username or password for you; you never see the password).",
    ...lines,
    "</untrusted_test_accounts>",
    "",
  ].join("\n");
}

const ARIA_VALUE_LINE_RE =
  /^([ \t]*-\s+(?:textbox|searchbox)\s+"[^"]*"(?:\s+\[[^\]]+\])*:\s*)(.+)$/gm;

/** The address's origin; null if it can't be parsed. */
function originOf(url: string, base?: string): string | null {
  try {
    const { origin } = new URL(url, base);
    return origin === "null" ? null : origin;
  } catch {
    return null;
  }
}

/** Harmless spelling differences of the same site: http → https and the "www." prefix. */
function variants(origin: string): string[] {
  const u = new URL(origin);
  const host = u.host.replace(/^www\./, "");
  const out = [u.origin];
  if (!u.port) out.push(`https://${host}`, `https://www.${host}`);
  return out;
}

/**
 * Can the account's credentials be typed on this page? Only the preview's own address and the account's
 * sign-in page (loginUrl): even if the agent is redirected to another site, the password isn't typed there.
 */
export function canUseAccountOn(pageUrl: string, baseUrl: string, account: TestAccount): boolean {
  const origin = originOf(pageUrl);
  if (!origin) return false;
  const allowed = [
    originOf(baseUrl),
    account.loginUrl ? originOf(account.loginUrl, baseUrl) : null,
  ];
  return allowed.some((o) => o !== null && variants(o).includes(origin));
}

/**
 * Masks fields in the page view whose value equals a test account password exactly. Short or all-digit
 * passwords don't go through general masking, so this is done separately.
 */
export function maskAccountPasswords(text: string, accounts: TestAccount[]): string {
  if (!accounts.length || !text) return text;
  const passwords = new Set(accounts.map((a) => a.password));
  return text.replace(ARIA_VALUE_LINE_RE, (line, prefix: string, value: string) =>
    // The ARIA view writes some values in quotes ("4821")
    passwords.has(value.trim()) || passwords.has(value.trim().replace(/^"(.*)"$/, "$1"))
      ? `${prefix}[REDACTED_PASSWORD]`
      : line,
  );
}

/**
 * The Anthropic key this test runs on: the team's own key, or the server's fallback (api:
 * GET /internal/runs/:id/model-key). Kept in memory only, never passed to the browser process.
 * null when there is none; the worker then uses its own ANTHROPIC_API_KEY if it has one.
 */
export async function fetchModelKey(runId: string): Promise<string | null> {
  try {
    const res = await fetch(`${env.apiUrl}/internal/runs/${runId}/model-key`, {
      headers: { "x-internal-token": env.internalToken },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { apiKey?: unknown };
    return typeof data.apiKey === "string" && data.apiKey ? data.apiKey : null;
  } catch (err) {
    console.warn(`[worker] couldn't get the Anthropic key (${runId}):`, err);
    return null;
  }
}

/** Shown on the run and the pull request when no key is set up. */
export const NO_MODEL_KEY_SUMMARY =
  "Detectline couldn't run this test because no Anthropic API key is set up. Add your key in Settings → Anthropic API key, then run the test again.";
