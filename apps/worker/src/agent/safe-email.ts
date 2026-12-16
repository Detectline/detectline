/**
 * No emails to real people: if the agent types a real-looking address (ali@gmail.com) into a sign-up,
 * contact or newsletter form, the customer's site may actually email that person. `fill` only allows
 * reserved domains that are never delivered (RFC 2606 / 6761: example.com, .test, .invalid...) or the
 * repository's own test accounts.
 *
 * Values without "@" or not shaped like an address (validation tests: "not-an-email") are allowed.
 * Password, card and code fields aren't checked (the value may contain "@"). The decision is deterministic.
 */

/** Domains that never reach a real mailbox. */
const RESERVED_DOMAINS = ["example.com", "example.net", "example.org"];
const RESERVED_TLDS = ["test", "example", "invalid", "localhost"];

// Address-like parts in the text: local part @ domain.tld
const EMAIL_RE = /[\p{L}\p{N}._%+-]+@((?:[\p{L}\p{N}-]+\.)+[\p{L}\p{N}-]{2,})/gu;

const isReservedDomain = (domain: string) => {
  const d = domain.toLowerCase().replace(/\.$/, "");
  return (
    RESERVED_DOMAINS.some((r) => d === r || d.endsWith(`.${r}`)) ||
    RESERVED_TLDS.includes(d.split(".").pop() ?? "")
  );
};

/**
 * The first address in the value that isn't on a reserved domain and isn't a test account; null if none.
 * `allowed`: the usernames of the repository's test accounts (exact).
 */
export function deliverableEmail(value: string, allowed: readonly string[] = []): string | null {
  const ok = new Set(allowed.map((a) => a.trim().toLowerCase()));
  for (const m of value.matchAll(EMAIL_RE)) {
    const address = m[0];
    if (ok.has(address.toLowerCase())) continue;
    if (!isReservedDomain(m[1]!)) return address;
  }
  return null;
}

/** The text sent to the model for a blocked fill (English). */
export function deliverableEmailMessage(address: string): string {
  return (
    `Not typed: "${address}" could be a real person's address, and the site may send it an email. ` +
    "Use an address at example.com instead (for example test.user@example.com), or a listed test " +
    "account. This is not a problem in the application."
  );
}
