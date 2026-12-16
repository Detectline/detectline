/**
 * Language for PR comments, checks and notifications (project setting repo_settings.report_language).
 * The dashboard stays in English; this is for the text developers read on the PR and in channels.
 *
 *   const L = lang("tr");  L("Passed", "Geçti")
 */
import { eq } from "drizzle-orm";
import { db } from "./db/client";
import { repoSettings } from "./db/schema";

export const REPORT_LANGUAGES = ["en", "tr"] as const;
export type Lang = (typeof REPORT_LANGUAGES)[number];

export const isLang = (v: unknown): v is Lang =>
  typeof v === "string" && (REPORT_LANGUAGES as readonly string[]).includes(v);

/** Short helper that picks text by language. */
export const lang =
  (l: Lang) =>
  (en: string, tr: string): string =>
    l === "tr" ? tr : en;

/** The project's report language (English without a setting). */
export async function reportLanguageOf(repoId: number | null | undefined): Promise<Lang> {
  if (!repoId) return "en";
  const [s] = await db
    .select({ l: repoSettings.reportLanguage })
    .from(repoSettings)
    .where(eq(repoSettings.repoId, repoId));
  return isLang(s?.l) ? s.l : "en";
}
