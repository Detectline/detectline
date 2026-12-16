/**
 * A session dropped mid-run: if after the agent signs in with the test account the site signs it out and
 * sends it to the sign-in page, that's usually not the tested step's bug (short session lifetime, the
 * preview restarting...). When recognized, the worker signs in again with the test account itself once
 * per run and leaves the model a note; the event is written to the run result (summary + `sessionDrops`)
 * and the trace.
 *
 * Kept narrow to avoid false alarms:
 * - The session counts as "open" only after the agent typed a password with `fill_credential` and moved
 *   to a page without a password field (the sign-in must really have happened).
 * - Drop: a visible password field and an address that's either the page where sign-in happened or a
 *   typical sign-in path (/login, /sign-in...). A password change form (/account/password) doesn't count.
 * - It doesn't count if the agent signed out itself (a Log out / Sign out click) or went to the sign-in
 *   page itself.
 * - Re-sign-in only happens on the main page (not an iframe) and at an address where the account can be
 *   used (canUseAccountOn). The password is never written to the model, the report or the trace.
 */
import type { Page } from "playwright";
import type { SessionDrop } from "@detectline/shared";
import { canUseAccountOn, type TestAccount } from "../access";

const LOGIN_PATH_RE =
  /(?:^|[/_.-])(?:log[-_]?in|sign[-_]?in|auth|session|sessions|giris|giriş|oturum-ac)(?:$|[/_.-])/i;
const LOGOUT_RE =
  /\b(?:log|sign)[\s-]?(?:out|off)\b|çıkış|oturumu kapat|abmelden|déconnexion|cerrar sesi[oó]n/i;

const PASSWORD_FIELD = 'input[type="password"]:visible';
const USERNAME_FIELD = [
  'input[autocomplete="username"]:visible',
  'input[type="email"]:visible',
  'input[name*="email" i]:visible',
  'input[name*="user" i]:visible',
  'input[name*="login" i]:visible',
  'input[id*="email" i]:visible',
  'input[id*="user" i]:visible',
].join(", ");

const pathOf = (url: string): string => {
  try {
    return new URL(url).pathname;
  } catch {
    return "/";
  }
};

/** Does the address look like a sign-in page (the path where sign-in happened or a typical sign-in path)? */
export function isSignInPath(path: string, loginPath?: string): boolean {
  return (loginPath !== undefined && path === loginPath) || LOGIN_PATH_RE.test(path);
}

/** Was the agent's last action signing out or going to the sign-in page on its own? */
export function isOwnSignOut(name: string, input: Record<string, unknown>): boolean {
  if (name === "click" || name === "hover") return LOGOUT_RE.test(String(input.name ?? ""));
  if (name === "goto") {
    const path = pathOf(new URL(String(input.url ?? ""), "http://x").href);
    return LOGIN_PATH_RE.test(path) || /log[-_]?out|sign[-_]?out/i.test(path);
  }
  return false;
}

async function passwordVisible(page: Page): Promise<boolean> {
  return (
    (await page
      .locator(PASSWORD_FIELD)
      .count()
      .catch(() => 0)) > 0
  );
}

/**
 * Fills the sign-in form on the page with the test account and submits it. Success: no password field
 * left after submitting. Never throws.
 */
export async function signInAgain(
  page: Page,
  account: TestAccount,
  baseUrl: string,
): Promise<boolean> {
  try {
    if (!canUseAccountOn(page.url(), baseUrl, account)) return false;
    const password = page.locator(PASSWORD_FIELD).first();
    const username = page.locator(USERNAME_FIELD).first();
    if ((await username.count()) > 0) await username.fill(account.username, { timeout: 5_000 });
    await password.fill(account.password, { timeout: 5_000 });
    await password.press("Enter", { timeout: 5_000 });
    // Until the form submission (page load or SPA) finishes: the password field must disappear
    await page
      .locator(PASSWORD_FIELD)
      .first()
      .waitFor({ state: "hidden", timeout: 10_000 })
      .catch(() => {});
    await page.waitForLoadState("load", { timeout: 10_000 }).catch(() => {});
    return !(await passwordVisible(page));
  } catch {
    return false;
  }
}

const label = (account: TestAccount) =>
  account.label
    .replace(/["\s]+/g, " ")
    .trim()
    .slice(0, 40);

/** The note sent to the model (English; the worker's own text). */
export function sessionDropNote(drop: SessionDrop): string {
  const start = `Detectline note: the site signed the test account out during the test and showed its sign-in page (${drop.path}).`;
  const reported =
    "The sign-out is reported separately; don't report it as a failure of the step you were testing.";
  if (drop.relogin === "succeeded") {
    return (
      `${start} Detectline signed back in as "${drop.account}" automatically (it does this only once per test). ` +
      `Go back to where you were and continue. ${reported}`
    );
  }
  if (drop.relogin === "failed") {
    return (
      `${start} Detectline tried to sign back in as "${drop.account}" but it didn't work. ` +
      `If the flow needs a signed-in user, sign in again with fill_credential. ${reported}`
    );
  }
  return (
    `${start} Detectline already signed back in once in this test, so it didn't do it again. ` +
    "If the flow needs a signed-in user, sign in again with fill_credential. " +
    "If the site keeps signing you out, say so in the summary."
  );
}

/** The sentence added to the run summary (English, goes to the PR comment). Empty without a drop. */
export function sessionDropSummary(drops: SessionDrop[]): string {
  const first = drops[0];
  if (!first) return "";
  const where = `on ${first.path} after step ${first.step}`;
  const relogin =
    first.relogin === "succeeded"
      ? "Detectline signed back in automatically."
      : "signing back in automatically didn't work.";
  const times = drops.length > 1 ? ` ${drops.length} times (first ${where})` : ` (${where})`;
  return `Note: the site signed the test account out during the test${times}; ${relogin}`;
}

interface SignIn {
  account: TestAccount;
  loginPath: string;
}

/**
 * The run's session state. The loop reports every action that runs with `noteAction`; the observation
 * (observation.ts) calls `check` before taking the page view.
 */
export class SessionWatcher {
  /** Session drops seen in the run (at most 10). */
  readonly drops: SessionDrop[] = [];
  // The password was typed, the sign-in result not seen yet
  private pending: SignIn | null = null;
  // Signed in (moved to a page without a password field)
  private signedIn: SignIn | null = null;
  private lastAction: { name: string; input: Record<string, unknown> } | null = null;
  private relogged = false;

  constructor(private readonly d: { baseUrl: string; accounts: TestAccount[] }) {}

  /** The account whose password was typed or that signed in; null if none (TOTP is typed for it). */
  get account(): TestAccount | null {
    return (this.pending ?? this.signedIn)?.account ?? null;
  }

  /** The loop: after every action that runs (before the observation). */
  noteAction(name: string, input: Record<string, unknown>, ok: boolean, pageUrl: string): void {
    this.lastAction = { name, input };
    if (!ok || name !== "fill_credential" || input.field !== "password") return;
    const wanted = String(input.account ?? "")
      .trim()
      .toLowerCase();
    const account = this.d.accounts.find((a) => a.label.toLowerCase() === wanted);
    if (account) this.pending = { account, loginPath: pathOf(pageUrl) };
  }

  /**
   * Before the observation: signs in again once if the session dropped. null without a drop; otherwise
   * the event and the note for the model. Never throws.
   */
  async check(page: Page, step: number): Promise<{ drop: SessionDrop; note: string } | null> {
    if (page.isClosed() || (!this.pending && !this.signedIn)) return null;
    const onPasswordForm = await passwordVisible(page);
    if (this.pending && !onPasswordForm) {
      this.signedIn = this.pending;
      this.pending = null;
      return null;
    }
    const session = this.signedIn;
    if (!session || !onPasswordForm) return null;
    const path = pathOf(page.url());
    if (!isSignInPath(path, session.loginPath)) return null;
    // The agent signed out itself: the session counts as closed, not dropped
    if (this.lastAction && isOwnSignOut(this.lastAction.name, this.lastAction.input)) {
      this.signedIn = null;
      return null;
    }
    this.signedIn = null;
    let relogin: SessionDrop["relogin"] = "skipped";
    if (!this.relogged) {
      this.relogged = true;
      relogin = (await signInAgain(page, session.account, this.d.baseUrl)) ? "succeeded" : "failed";
      if (relogin === "succeeded") this.signedIn = session;
    }
    const drop: SessionDrop = {
      step,
      path: path.slice(0, 300),
      account: label(session.account),
      relogin,
    };
    if (this.drops.length < 10) this.drops.push(drop);
    return { drop, note: sessionDropNote(drop) };
  }
}
