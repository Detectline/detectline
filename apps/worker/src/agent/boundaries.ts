/**
 * Keeps untrusted text from escaping the <untrusted_...> boundary. All boundary tags (PR, project context,
 * test accounts and future ones) are neutralized in one place: spellings with spaces, uppercase, a missing
 * close or full-width (＜) too.
 *
 * The tag isn't removed but turned into square brackets: removing it would recreate a nested tag
 * (`<</untrusted_x>untrusted_x>`).
 */
// Invisible characters (zero-width spaces etc.) can be squeezed into the tag
const INVISIBLE_RE = /[­​-‏⁠-⁤﻿]/g;
const TAG_RE = /[<＜]\s*[/／]?\s*(untrusted_[a-z_]{0,40})\s*[>＞]?/gi;

export function neutralizeContextBoundaries(text: string): string {
  const visible = text.replace(INVISIBLE_RE, "");
  // If the tag only appears once invisible characters are dropped, that form is cleaned;
  // otherwise the text stays as is (so emoji joiners aren't broken)
  const base = new RegExp(TAG_RE.source, "i").test(visible) ? visible : text;
  return base.replace(TAG_RE, (_m, name: string) => `[${name.toLowerCase()}]`);
}
