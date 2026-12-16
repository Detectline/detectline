/** A page or browser that crashed during the test (usually the page's excessive memory use). */

/** The message the customer sees (PR comment). */
export const PAGE_CRASHED_SUMMARY =
  "The page crashed the browser during the test, most likely because it used too much memory.";

/** Is this Playwright's error for a crashed page? */
export const isPageCrash = (message: string): boolean =>
  /\b(?:Target|Page) crashed\b/.test(message);
