/**
 * A clean browser session independent of the run (no cookies, cart or sign-in): the run's steps are replayed
 * here without asking the model. Used by reproduction (reproduce.ts) and the double-click check
 * (double-submit.ts). The session opens with the same protections as the run's (egress proxy, SSRF check,
 * device, Vercel secret; browser/session.ts).
 */
import type { RunAccess } from "../access";
import type { ControlProblem } from "../browser/control-visibility";
import {
  watchDuplicateRequests,
  type DuplicateRequestWatcher,
} from "../browser/duplicate-requests";
import { watchPageProblems, type PageProblemWatcher } from "../browser/page-problems";
import { openFirstPage } from "../browser/preview-ready";
import { openSession, type BrowserSession, type SessionOptions } from "../browser/session";
import { BrowserTabs } from "../browser/tabs";
import type { Pack } from "../packs";
import type { ToolContext } from "./tools";

/** A tool call run in the run (raw input; in memory only, written nowhere). */
export interface RecordedCall {
  step: number;
  tool: string;
  input: Record<string, unknown>;
  ok: boolean;
  /** fill typed into a sensitive field (password, card, OTP). */
  sensitive?: boolean;
  /** Number of mutating requests to the site's own address the step started (POST, PUT...). */
  mutations?: number;
  /** The reason measured on a failed click/hover (control hidden, covered...): evidence in the replay. */
  control?: ControlProblem;
}

/** Tools not run in the replay: they don't change the page (looking, getting sandbox data). */
export const SKIPPED_TOOLS = new Set(["look", "get_test_card", "get_otp", "finish"]);

export interface CleanSessionDeps {
  baseUrl: string;
  packs: Pack[];
  access: RunAccess;
  session: Pick<SessionOptions, "device" | "previewAccess" | "locale" | "timezoneId">;
  headless: boolean;
  previewReadyTimeoutMs: number;
  /** In tests: opening the session can be stubbed. */
  open?: typeof openSession;
}

export interface CleanSession {
  session: BrowserSession;
  ctx: ToolContext & { tabs: BrowserTabs };
  pageProblems: PageProblemWatcher;
  duplicates: DuplicateRequestWatcher;
}

/** Opens the clean session and loads the first page; closing it is the caller's job (`session.close()`). */
export async function openCleanSession(d: CleanSessionDeps, until: number): Promise<CleanSession> {
  const session = await (d.open ?? openSession)(d.headless, d.session);
  try {
    const pageProblems = watchPageProblems(session.page, d.baseUrl);
    const duplicates = watchDuplicateRequests(session.page.context(), d.baseUrl);
    const ctx: ToolContext = {
      page: session.page,
      baseUrl: d.baseUrl,
      packs: d.packs,
      activeFrame: null,
      accounts: d.access.accounts,
      looks: { used: 0 },
      ...(d.session.locale ? { locale: d.session.locale } : {}),
    };
    const tabs = new BrowserTabs(session.page.context(), session.page, (page) => {
      ctx.page = page;
      ctx.activeFrame = null;
    });
    ctx.tabs = tabs;
    await openFirstPage(ctx.page, d.baseUrl, {
      timeoutMs: Math.min(d.previewReadyTimeoutMs, Math.max(0, until - Date.now())),
      beforeRetry: () => {
        pageProblems.reset();
        duplicates.reset();
      },
    });
    return { session, ctx: Object.assign(ctx, { tabs }), pageProblems, duplicates };
  } catch (err) {
    await session.close().catch(() => {});
    throw err;
  }
}

/** After an action, waits for the site's pending requests and a newly opened tab (as in the loop). */
export async function settleAfterAction(s: CleanSession): Promise<void> {
  await s.pageProblems.settle();
  await s.ctx.tabs.settle();
}
