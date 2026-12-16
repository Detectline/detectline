/**
 * Tabs and browser dialogs (alert / confirm / prompt).
 *
 * Dialogs: in Playwright every dialog is dismissed when there's no listener, so `confirm()` always
 * returns "Cancel"; at something like "Do you want to empty the cart?" nothing happens and the agent
 * may think it's the site's bug. The page freezes while a dialog is open, so we can't wait for the
 * model's answer: the dialog is answered right away. The default is "accept" (a user who pressed the
 * button intends to continue); the agent can also try the "Cancel" path with `on_dialog: "dismiss"`
 * on click / press_key. The choice holds until the next tool call, because the dialog can open a
 * bit after the action too (e.g. when a request returns).
 *
 * Tabs: `target=_blank` links, `window.open`, 3D Secure and social sign-in windows open new tabs. A new
 * tab becomes active automatically, as the user would see it. If the active tab closes itself (payment
 * windows often do when done) we return to the tab that opened it.
 * At most MAX_TABS tabs are kept open.
 *
 * What happened is given to the agent (text) and the training trace (structured) with `drain()`.
 * Request checks (SSRF), the Vercel secret and the video mask are at the context level, so they apply
 * to new tabs too.
 */
import type { BrowserContext, Dialog, Page } from "playwright";
import type { BrowserEvent } from "@detectline/shared";
import {
  blockedDialogNote,
  blockTraceFields,
  destructiveCategory,
  type GuardCategory,
} from "./destructive";

export const MAX_TABS = 5;
const MAX_EVENTS_PER_DRAIN = 10;
const MAX_EVENTS_TOTAL = 50;
const MAX_TEXT_CHARS = 300;
const MAX_URL_CHARS = 200;
/** The longest wait for a new tab that was announced but hasn't arrived yet. */
const POPUP_ARRIVAL_TIMEOUT_MS = 5_000;
/** The longest wait for the new active tab's first load. */
const NEW_TAB_LOAD_TIMEOUT_MS = 5_000;

/** The tab line in the view (written by the worker, not the page's text). */
export const TABS_LINE_RE = /^Tabs: .*\n/m;

export type DialogAnswer = "accept" | "dismiss";

const oneLine = (s: string, max: number) => s.replace(/\s+/g, " ").trim().slice(0, max);

/** Tab opened event: the URL and index are read when given to the agent (once the page loads). */
type PendingEvent = BrowserEvent | { kind: "tab_opened_ref"; page: Page; index: number };

export class BrowserTabs {
  private readonly pages: Page[] = [];
  private readonly openers = new Map<Page, Page>();
  private readonly pending: PendingEvent[] = [];
  private recorded = 0;
  private dialogAnswer: DialogAnswer = "accept";
  private activePage: Page;
  /** A new tab active since the last drain whose load hasn't been awaited yet. */
  private freshTab: Page | null = null;
  /**
   * Chromium's "opening a new window" notifications (Page.windowOpen) and incoming new tabs.
   * Playwright announces a new tab when it has finished its own setup; on a loaded machine that could
   * come after the agent's action ended, and the agent looked at the old tab for a step.
   * windowOpen arrives before the action ends: if the counts differ, a tab is on its way.
   */
  private windowOpens = 0;
  private tabsArrived = 0;
  private arrivalWaiters: Array<() => void> = [];

  constructor(
    private readonly context: BrowserContext,
    first: Page,
    private readonly onActivate: (page: Page) => void = () => {},
    /**
     * Irreversible action types the instructions ask for (browser/destructive.ts). Otherwise a dialog
     * confirming an irreversible action is always dismissed.
     */
    private readonly allowedDestructive: ReadonlySet<GuardCategory> = new Set(),
  ) {
    this.activePage = first;
    this.track(first);
    context.on("page", (page) => this.opened(page));
  }

  get active(): Page {
    return this.activePage;
  }

  get count(): number {
    return this.pages.length;
  }

  /** The answer to dialogs opened from now on (until the next tool call). */
  answerDialogsWith(answer: DialogAnswer): void {
    this.dialogAnswer = answer;
  }

  /** Switches to the tab the agent asked for. */
  async switchTo(index: number): Promise<Page> {
    const page = this.pages[index];
    if (!Number.isInteger(index) || !page) {
      throw new Error(`There is no tab ${index}. Open tabs: ${this.describeTabs()}`);
    }
    this.activate(page);
    await page.bringToFront().catch(() => {});
    return page;
  }

  /** The tab line added to the top of the view; empty with a single tab (the existing view doesn't change). */
  tabsLine(): string {
    return this.pages.length > 1 ? `Tabs: ${this.describeTabs()}\n` : "";
  }

  /**
   * Waits for an announced new tab to arrive (at most a few seconds), then for the new active tab's
   * first load. Doesn't wait at all on steps that open no new window.
   */
  async settle(): Promise<void> {
    if (this.windowOpens > this.tabsArrived) {
      const arrived = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), POPUP_ARRIVAL_TIMEOUT_MS);
        this.arrivalWaiters.push(() => {
          if (this.windowOpens <= this.tabsArrived) {
            clearTimeout(timer);
            resolve(true);
          }
        });
        // May have arrived in the meantime
        this.wakeArrivalWaiters();
      });
      // If it didn't arrive (e.g. the browser blocked the window), later steps shouldn't wait for nothing
      if (!arrived) this.tabsArrived = this.windowOpens;
      this.arrivalWaiters = [];
    }
    const fresh = this.freshTab;
    this.freshTab = null;
    if (fresh && !fresh.isClosed()) {
      await fresh
        .waitForLoadState("domcontentloaded", { timeout: NEW_TAB_LOAD_TIMEOUT_MS })
        .catch(() => {});
    }
  }

  /** Returns what happened since the last call and empties the buffer. */
  drain(): BrowserEvent[] {
    return this.pending
      .splice(0, this.pending.length)
      .slice(0, MAX_EVENTS_PER_DRAIN)
      .map((e) => {
        if (e.kind !== "tab_opened_ref") return e;
        // If the tab closed in the meantime, its index at opening is written
        const now = this.pages.indexOf(e.page);
        return {
          kind: "tab_opened" as const,
          tab: now >= 0 ? now : e.index,
          url: oneLine(e.page.url(), MAX_URL_CHARS),
        };
      });
  }

  private describeTabs(): string {
    return this.pages
      .map((p, i) => `[${i}${p === this.activePage ? ", current" : ""}] ${p.url().slice(0, 100)}`)
      .join("  ");
  }

  private push(event: PendingEvent): void {
    // A page opening dialogs nonstop shouldn't flood the trace and the model; dialogs are still answered
    if (this.recorded >= MAX_EVENTS_TOTAL) return;
    this.recorded += 1;
    this.pending.push(event);
  }

  private activate(page: Page): void {
    this.activePage = page;
    this.onActivate(page);
  }

  private track(page: Page): void {
    this.pages.push(page);
    // A stuck page shouldn't keep the run waiting forever (same limits as the first tab)
    page.setDefaultTimeout(15_000);
    page.setDefaultNavigationTimeout(30_000);
    page.on("dialog", (dialog) => void this.answer(dialog));
    page.on("close", () => this.closed(page));
    void this.watchWindowOpen(page);
  }

  /** Counts the tab's "opening a new window" notifications (Chromium only; errors swallowed). */
  private async watchWindowOpen(page: Page): Promise<void> {
    try {
      const cdp = await this.context.newCDPSession(page);
      cdp.on("Page.windowOpen", () => {
        this.windowOpens += 1;
      });
      await cdp.send("Page.enable");
    } catch {
      // Without CDP or if the page closed, the old behavior (no notifications)
    }
  }

  private wakeArrivalWaiters(): void {
    for (const wake of [...this.arrivalWaiters]) wake();
  }

  private opened(page: Page): void {
    if (this.pages.includes(page)) return;
    this.tabsArrived += 1;
    this.wakeArrivalWaiters();
    // Limit: the oldest background tab is closed (the first and the active tab are never closed)
    if (this.pages.length >= MAX_TABS) {
      const victim = this.pages.find((p, i) => i > 0 && p !== this.activePage);
      if (victim) void victim.close().catch(() => {});
    }
    const opener = this.activePage;
    this.openers.set(page, opener);
    void page.opener().then(
      (real) => {
        if (real) this.openers.set(page, real);
      },
      () => {},
    );
    this.track(page);
    this.push({ kind: "tab_opened_ref", page, index: this.pages.length - 1 });
    this.freshTab = page;
    this.activate(page);
  }

  private closed(page: Page): void {
    const index = this.pages.indexOf(page);
    if (index === -1) return;
    this.pages.splice(index, 1);
    if (this.freshTab === page) this.freshTab = null;
    let switchedTo: number | undefined;
    if (page === this.activePage && this.pages.length > 0) {
      const opener = this.openers.get(page);
      const next = opener && this.pages.includes(opener) ? opener : this.pages.at(-1)!;
      this.activate(next);
      switchedTo = this.pages.indexOf(next);
    }
    this.openers.delete(page);
    this.push({
      kind: "tab_closed",
      url: oneLine(page.url(), MAX_URL_CHARS),
      ...(switchedTo !== undefined ? { switchedTo } : {}),
    });
  }

  private async answer(dialog: Dialog): Promise<void> {
    const type = dialog.type() as Extract<BrowserEvent, { kind: "dialog" }>["dialogType"];
    // A dialog confirming an irreversible action (if the instructions don't ask for it) is dismissed:
    // even if the agent pressed an innocently named button ("Continue"), the dialog states the real action
    const category =
      type === "confirm" || type === "prompt" ? destructiveCategory(dialog.message()) : null;
    const blocked = category && !this.allowedDestructive.has(category) ? category : null;
    // The leave-page warning is always accepted: the agent's action (goto) must continue
    const answer: DialogAnswer = blocked
      ? "dismiss"
      : type === "beforeunload"
        ? "accept"
        : this.dialogAnswer;
    try {
      if (answer === "accept") {
        await dialog.accept(type === "prompt" ? dialog.defaultValue() : undefined);
      } else {
        await dialog.dismiss();
      }
    } catch {
      // If the page closed in the meantime the dialog closed too
    }
    this.push({
      kind: "dialog",
      dialogType: type,
      message: oneLine(dialog.message(), MAX_TEXT_CHARS),
      action: answer === "accept" ? "accepted" : "dismissed",
      ...(blocked ? blockTraceFields(blocked) : {}),
    });
  }
}

/** The text shown to the model (English): what happened in the browser since the previous action. */
export function describeBrowserEvents(events: BrowserEvent[]): string {
  if (events.length === 0) return "";
  const lines = events.map((e) => {
    switch (e.kind) {
      case "dialog": {
        const blocked = e.blockedDestructive ?? (e.blockedMassMessage ? "mass_message" : null);
        return blocked
          ? `- ${/^[aeiou]/.test(e.dialogType) ? "An" : "A"} ${e.dialogType} dialog appeared${e.message ? `: "${e.message}"` : ""}. ${blockedDialogNote(blocked)} This is not a problem in the application.`
          : `- ${/^[aeiou]/.test(e.dialogType) ? "An" : "A"} ${e.dialogType} dialog appeared${e.message ? `: "${e.message}"` : ""}. It was ${e.action}.`;
      }
      case "tab_opened":
        return `- A new tab opened (tab ${e.tab}): ${e.url}`;
      case "tab_closed":
        return `- A tab closed: ${e.url}${e.switchedTo !== undefined ? `. You are back on tab ${e.switchedTo}.` : ""}`;
    }
  });
  return `Browser events since your last action:\n${lines.join("\n")}`;
}
