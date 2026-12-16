/**
 * Name rules (sign-up and profile update, auth.ts).
 *
 * The name appears as "Hi <name>," in the verification email, and sign-up works with any address:
 * without limits someone could write "Your account is suspended, sign in here: evil.com" and make
 * our domain email it to anyone. Names also go to team lists, Slack and PR messages. So: at most 100
 * characters, no line breaks and no links.
 */
export const NAME_MAX = 100;

const LINK =
  /:\/\/|\bwww\.|\b[a-z0-9-]+\.(?:com|net|org|io|ai|co|ru|xyz|top|info|biz|link|click|site|online|me|app|dev|ly|gl|cc|tk|us|uk|de|tr|live|shop|store|page|cn)\b/i;

/** Whitespace is collapsed; null if it doesn't conform. */
export function normalizeDisplayName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  if (/[\r\n\u2028\u2029]/.test(raw)) return null;
  const name = raw.replace(/\s+/g, " ").trim();
  if (!name || name.length > NAME_MAX || LINK.test(name)) return null;
  return name;
}
