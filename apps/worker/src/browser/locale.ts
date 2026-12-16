/**
 * The browser's language and time zone. If a site isn't tested in its users' language, date, amount and
 * text formats differ from what real users see (e.g. "59,90 $" on an American site, or the wrong day's
 * date) and can produce false alarms.
 *
 * Without them in the job (RunJob), the default behavior: language DEFAULT_LOCALE, the worker server's time
 * zone; the prompt and trace don't change at all. Invalid values are ignored (the run doesn't drop).
 */
import type { RunJob } from "@detectline/shared";

/**
 * The browser language when the job doesn't set one. DEFAULT_BROWSER_LOCALE overrides it; the eval
 * runner uses that to replay cassettes recorded with tr-TR.
 */
export const DEFAULT_LOCALE = validLocale(process.env.DEFAULT_BROWSER_LOCALE) ?? "en-US";

export interface BrowserLocale {
  locale: string;
  timezoneId?: string;
  /** A language or time zone other than the default was requested (written to the prompt and trace). */
  custom: boolean;
}

function validLocale(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    return Intl.getCanonicalLocales(value)[0];
  } catch {
    return undefined;
  }
}

function validTimeZone(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: value }).resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
}

/** The browser setting from the job's language and time zone; the default if invalid. */
export function browserLocale(job: Pick<RunJob, "locale" | "timezoneId">): BrowserLocale {
  const locale = validLocale(job.locale) ?? DEFAULT_LOCALE;
  const timezoneId = validTimeZone(job.timezoneId);
  return {
    locale,
    ...(timezoneId ? { timezoneId } : {}),
    custom: locale !== DEFAULT_LOCALE || timezoneId !== undefined,
  };
}

/** The note going to the model (English); empty with the default setting (today's prompt doesn't change). */
export function localeContextBlock(l: BrowserLocale): string {
  if (!l.custom) return "";
  return `Browser: language ${l.locale}${l.timezoneId ? `, time zone ${l.timezoneId}` : ""}. Dates, amounts and texts appear as users with these settings see them.\n`;
}

/**
 * The page's own declared language (<html lang>), canonicalized; undefined if missing or invalid. Values
 * without a region like "en" stay as is (the browser picks the default region).
 */
export function siteLanguageOf(lang: string | null | undefined): string | undefined {
  const v = (lang ?? "").trim().replace(/_/g, "-");
  if (!/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8}){0,3}$/.test(v)) return undefined;
  return validLocale(v);
}
