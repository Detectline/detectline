/**
 * Which environment we run in: staging if APP_ENV=staging, otherwise (also when unset) production.
 * Staging and production use the same image; only .env differs (docs/ARCHITECTURE.md).
 *
 * On staging email subjects and GitHub check names are marked; the web reads GET /env and shows a
 * banner at the top of the page. A separate module so it can be tested without env.ts's required
 * variables.
 */
export type AppEnv = "staging" | "production";

export const parseAppEnv = (value: string | undefined): AppEnv =>
  value?.trim().toLowerCase() === "staging" ? "staging" : "production";

export const appEnv: AppEnv = parseAppEnv(process.env.APP_ENV);

/** Email subject: "[staging] " prefixed on staging. */
export const envSubject = (subject: string, current: AppEnv = appEnv) =>
  current === "staging" ? `[staging] ${subject}` : subject;

/**
 * GitHub check name: "Detectline [staging]" on staging. If both Apps are installed on a test
 * repository the checks don't mix. The device suffix comes after: "Detectline [staging] (Galaxy S24)".
 */
export const envCheckName = (name: string, current: AppEnv = appEnv) =>
  current === "staging" ? `${name} [staging]` : name;
