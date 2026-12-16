/**
 * The observation sent to the model after each action: the page view, page problems (JS errors, 5xx)
 * and browser events (dialogs, tabs). Used by agent/loop.ts.
 *
 * - First the site's pending requests and a newly opened tab are awaited (giving late errors and
 *   responses time), then the view is taken, then the problems accumulated so far are drained.
 * - Passwords, cards and OTPs typed in this run are masked in the view (even short test account
 *   passwords); problems and events are masked too and written to the training trace in structured form.
 * - Every view shown to the agent is recorded (PageLog, PageMap): learned facts are verified against
 *   them and the page map comes from them.
 * - In page diff mode only changed lines go out on the same page (page-diff.ts).
 * - Worker measurements in the view ("Layout:" mobile overflow, "Visibility:" unreadable text) are
 *   collected as visual findings; reminded once at finish (finish-guard.ts).
 * - If the site returns a rate limit (HTTP 429) the worker waits as long as the site asks without
 *   asking the model and leaves the model a note; if it persists the loop stops the run (browser/rate-limit.ts).
 * - If the site signed the test account out and sent it to the sign-in page, the worker signs in
 *   again once and leaves the model a note (browser/session-drop.ts).
 * - Messages that appeared in an alert / status / aria-live region during the action and vanished
 *   before the view was taken are written to the trace; if on (BRIEF_MESSAGES_ENABLED) they also go
 *   to the model with a "Messages shown briefly" note (browser/live-messages.ts).
 * - If the test account has an authenticator key, the worker types the code itself on the two-step
 *   verification screen after sign-in and leaves the model a note; the code and key are masked (browser/totp.ts).
 * - A WCAG audit (axe-core) runs once per tested page; not shown to the model, only goes to the
 *   report and the trace (browser/wcag-audit.ts).
 * - When a payment form opens mid-run, that provider's notes are added with this observation (the
 *   loop produces the notes: tied to the packs and the first prompt; packs/).
 */
import type Anthropic from "@anthropic-ai/sdk";
import type {
  BrowserEvent,
  DuplicateRequest,
  PageProblem,
  RateLimitSighting,
  SessionDrop,
  TotpEntry,
} from "@detectline/shared";
import { maskAccountPasswords, type TestAccount } from "../access";
import { findBrokenData } from "../browser/broken-data";
import {
  captchaNote,
  findCaptcha,
  type CaptchaKind,
  type CaptchaSighting,
} from "../browser/captcha";
import { EMAIL_WALL_NOTE, findEmailWall } from "../browser/email-wall";
import { SMS_WALL_NOTE, findSmsWall } from "../browser/sms-wall";
import type { DuplicateRequestWatcher } from "../browser/duplicate-requests";
import type { PageProblemWatcher } from "../browser/page-problems";
import {
  MAX_RATE_LIMIT_STREAK,
  WAIT_BUDGET_MS,
  rateLimitNote,
  waitFor,
  type RateLimitWatcher,
} from "../browser/rate-limit";
import type { PerformanceWatcher } from "../browser/performance";
import {
  briefMessages,
  briefMessagesNote,
  type LiveMessageWatcher,
} from "../browser/live-messages";
import type { SessionWatcher } from "../browser/session-drop";
import type { TotpEntrant } from "../browser/totp";
import type { WcagAuditor } from "../browser/wcag-audit";
import { LAYOUT_LINE_RE, snapshot } from "../browser/session";
import { TABS_LINE_RE, type BrowserTabs } from "../browser/tabs";
import { IMAGES_LINE_RE, VISIBILITY_LINE_RE, type HiddenText } from "../browser/visibility";
import type { SecretScrubber } from "../privacy/scrub";
import { observationBlocks } from "./conversation";
import { PageLog } from "./grounding";
import type { BrokenDataFindings } from "./broken-data-findings";
import { AccessibilityFindings } from "./accessibility-findings";
import { VisualFindings } from "./visual-findings";
import { PageViewTracker, type PageViewKind } from "./page-diff";
import { PageMap } from "./page-map";
import type { ToolContext } from "./tools";

export interface Observation {
  problems: PageProblem[];
  events: BrowserEvent[];
  duplicates: DuplicateRequest[];
  /** Structured fields added to the trace turn (not written at all if empty). */
  trace: {
    pageProblems?: PageProblem[];
    duplicateRequests?: DuplicateRequest[];
    browserEvents?: BrowserEvent[];
    providerNotes?: string[];
    captcha?: CaptchaSighting;
    captchaNote?: string;
    emailWall?: boolean;
    emailWallNote?: string;
    smsWall?: boolean;
    smsWallNote?: string;
    rateLimit?: RateLimitSighting;
    rateLimitNote?: string;
    sessionDrop?: SessionDrop;
    sessionNote?: string;
    briefMessages?: string[];
    briefMessagesNote?: string;
    totp?: TotpEntry;
    totpNote?: string;
  };
  blocks: Anthropic.Messages.TextBlockParam[];
  pageKind: PageViewKind;
  /** A CAPTCHA visible on the page (browser/captcha.ts); if it blocks, the loop stops the run. */
  captcha?: CaptchaSighting;
  /** The page is a "check your inbox" screen (browser/email-wall.ts). */
  emailWall?: boolean;
  /** The page is an "enter the code we sent to your phone" screen (browser/sms-wall.ts). */
  smsWall?: boolean;
  /**
   * The site's rate limit persists (MAX_RATE_LIMIT_STREAK observations in a row, or the wait budget
   * ran out): the loop stops the run.
   */
  rateLimitStop?: boolean;
}

export interface ObserverDeps {
  toolCtx: ToolContext;
  tabs: BrowserTabs;
  pageProblems: PageProblemWatcher;
  /** Double submission (the same request several times at once); not shown at all otherwise. */
  duplicates?: DuplicateRequestWatcher;
  perf: PerformanceWatcher | null;
  scrubber: SecretScrubber;
  accounts: TestAccount[];
  /** On a mobile device, horizontal overflow of the page is measured. */
  checkOverflow: boolean;
  /** Page diff mode. */
  pageDiff: boolean;
  /** The preview's address: the SMS / 2FA wall is only looked for here. */
  baseUrl: string;
  /** The site's 429s; no waiting otherwise. */
  rateLimit?: RateLimitWatcher;
  /** Messages shown briefly in live regions; not collected otherwise. */
  liveMessages?: LiveMessageWatcher;
  /** Brief messages go to the model as a note; when off they're only written to the trace. */
  showBriefMessages?: boolean;
  /** The test account's session; drops aren't looked for otherwise. */
  session?: SessionWatcher;
  /** Authenticator code entry; not typed otherwise (or if the account has no key). */
  totp?: TotpEntrant;
  /** The run's time limit (epoch ms): 429 waits don't go past it. */
  deadline?: () => number;
  /** The step count so far (the view record keeps which step it was seen at). */
  stepCount: () => number;
  /** WCAG audit; not run otherwise (if off). */
  wcag?: WcagAuditor;
  /** Broken data measurement; not measured otherwise (if no trace is collected). */
  brokenData?: BrokenDataFindings;
  /** Notes for payment providers newly seen on the page (the worker's own text). */
  providerNotes: () => Promise<string[]>;
}

export class Observer {
  readonly pageLog = new PageLog();
  readonly pageMap = new PageMap();
  /** Visual problems measured during the run (shown to the model at finish). */
  readonly visual = new VisualFindings();
  /** Unlabeled controls on tested pages (shown to the model at finish). */
  readonly accessibility = new AccessibilityFindings();
  private readonly pageViews: PageViewTracker;
  // The page the model sees in its next decision: the full view (always written in full in the
  // trace) and, in diff mode, the diff text sent to the model
  private lastView = "";
  // The CAPTCHA note goes once per kind + page
  private readonly captchaNoted = new Set<string>();
  /** The last CAPTCHA seen in the run and its page (for an unfinished result if the model gets stuck and finishes). */
  lastCaptcha: { kind: CaptchaKind; path: string } | null = null;
  // The email wall note goes once per page
  private readonly emailWallNoted = new Set<string>();
  /** The path if the page in the last observation is an email wall, otherwise null (if the model finishes there). */
  emailWallPath: string | null = null;
  // The SMS / 2FA wall note goes once per page
  private readonly smsWallNoted = new Set<string>();
  /** The path if the page in the last observation is an SMS / 2FA code wall, otherwise null (if the model finishes there). */
  smsWallPath: string | null = null;
  /** The last request path that returned 429 in the run (for an unfinished result if the model gets stuck and finishes). */
  lastRateLimitPath: string | null = null;
  // Number of observations in a row with 429s and the total time waited for 429s during the run
  private rateLimitStreak = 0;
  private rateLimitWaitedMs = 0;
  private lastPageDiff: string | undefined;

  constructor(private readonly d: ObserverDeps) {
    this.pageViews = new PageViewTracker(d.pageDiff);
  }

  /** The (masked) page view sent to the model; also added to the view record. */
  private async modelSnapshot(): Promise<string> {
    const { toolCtx, tabs, scrubber } = this.d;
    // Measurement behind the "Visibility:" line in the view (structured, for findings)
    let hidden: HiddenText[] = [];
    let broken: string[] = [];
    const view = maskAccountPasswords(
      scrubber.maskRegistered(
        tabs.tabsLine() +
          (await snapshot(toolCtx.page, toolCtx.activeFrame, {
            checkOverflow: this.d.checkOverflow,
            onHiddenTexts: (h) => {
              hidden = h;
            },
            onBrokenImages: (b) => {
              broken = b;
            },
          })),
      ),
      this.d.accounts,
    );
    // The address comes from the header of the view the model saw (the page may have changed since).
    // The "Layout:" line is the worker's measurement, not page text: learned facts shouldn't be
    // verified against it (otherwise "the page overflows" could become a permanent project note)
    const pageText = view
      .replace(LAYOUT_LINE_RE, "")
      .replace(VISIBILITY_LINE_RE, "")
      .replace(IMAGES_LINE_RE, "")
      .replace(TABS_LINE_RE, "");
    const url = view.match(/^URL: (\S+)/m)?.[1] ?? toolCtx.page.url();
    this.pageLog.record(this.d.stepCount(), url, pageText);
    this.visual.recordOverflow(url, view);
    this.visual.recordBrokenImages(
      url,
      broken.map((b) => maskAccountPasswords(scrubber.maskRegistered(b), this.d.accounts)),
    );
    this.accessibility.record(url, pageText);
    this.visual.recordHidden(url, hidden, (t) =>
      maskAccountPasswords(scrubber.maskRegistered(t), this.d.accounts),
    );
    this.pageMap.add(pageText);
    return view;
  }

  /** The observation sent to the model after an action. */
  async observe(): Promise<Observation> {
    const { toolCtx, tabs, pageProblems, perf, scrubber } = this.d;
    await pageProblems.settle();
    // Don't let a WCAG audit started on the previous view overlap with the view
    await this.d.wcag?.settle();
    // If the site returned a rate limit, wait as long as the site asks without asking the model
    const { sighting: rateLimit, stop: rateLimitStop } = await this.waitOutRateLimit();
    // If the session dropped (sent to the sign-in page), sign in again once before taking the page
    // view: the model sees the page after sign-in. The path and account name are masked
    const session = this.d.session
      ? await this.d.session.check(toolCtx.page, this.d.stepCount()).catch(() => null)
      : null;
    if (session) await pageProblems.settle();
    const sessionDrop = session ? scrubber.scrubValue(session.drop) : undefined;
    const sessionText = session ? scrubber.scrub(session.note) : undefined;
    // If an authenticator code is asked after sign-in and the account has a key, the worker types the
    // code; the model sees the page after the code screen. The code joins the values to mask before typing
    const totp = this.d.totp
      ? await this.d.totp
          .check(toolCtx.page, this.d.session?.account ?? null, this.d.stepCount(), (code) =>
            scrubber.registerSecret(code, "otp"),
          )
          .catch(() => null)
      : null;
    if (totp) await pageProblems.settle();
    const totpEntry = totp ? scrubber.scrubValue(totp.entry) : undefined;
    const totpText = totp ? scrubber.scrub(totp.note) : undefined;
    // If the action opened a new tab, wait for its first load
    await tabs.settle();
    await perf?.sample(toolCtx.page).catch(() => {});
    const page = await this.modelSnapshot();
    // In diff mode only changed lines go out on the same page; always the full page when off
    const pageView = this.pageViews.next(page);
    this.lastView = page;
    this.lastPageDiff = pageView.kind === "diff" ? pageView.text : undefined;
    // Brief messages no longer visible when the view was taken; masked the same way as the view
    const brief = briefMessages(
      (this.d.liveMessages?.drain() ?? []).map((m) =>
        maskAccountPasswords(scrubber.maskRegistered(m), this.d.accounts),
      ),
      page,
    );
    const briefText =
      brief.length && this.d.showBriefMessages ? briefMessagesNote(brief) : undefined;
    const problems = pageProblems.drain().map((p) => scrubber.scrubValue(p));
    // Dialog text and tab URLs come from the site: masked, shown as data
    const events = tabs.drain().map((e) => scrubber.scrubValue(e));
    // The path comes from the site: masked
    const duplicates = (this.d.duplicates?.drain() ?? []).map((d) => scrubber.scrubValue(d));
    const notes = await this.d.providerNotes();
    // CAPTCHAs aren't solved: a note goes to the model once for a checkbox; the loop stops a blocking one
    const captcha = (await findCaptcha(toolCtx.page)) ?? undefined;
    let captchaText: string | undefined;
    let path = "/";
    try {
      path = new URL(toolCtx.page.url()).pathname;
    } catch {
      // couldn't read the address
    }
    if (captcha) {
      this.lastCaptcha = { kind: captcha.kind, path };
      const key = `${captcha.kind}:${path}`;
      if (!captcha.blocking && !this.captchaNoted.has(key)) {
        this.captchaNoted.add(key);
        captchaText = captchaNote(captcha.kind);
      }
    }
    // The inbox can't be opened: one note per page to the model for a "check your email" screen
    const emailWall = await findEmailWall(toolCtx.page);
    this.emailWallPath = emailWall ? path : null;
    let emailWallText: string | undefined;
    if (emailWall && !this.emailWallNoted.has(path)) {
      this.emailWallNoted.add(path);
      emailWallText = EMAIL_WALL_NOTE;
    }
    const rateLimitText = rateLimit ? rateLimitNote(rateLimit.hits, rateLimit.waitedMs) : undefined;
    // SMS can't be received: one note per page for an "enter the code we sent to your phone" screen.
    // If it appears together with an email wall it counts as the email wall
    const smsWall = !emailWall && (await findSmsWall(toolCtx.page, this.d.baseUrl));
    this.smsWallPath = smsWall ? path : null;
    let smsWallText: string | undefined;
    if (smsWall && !this.smsWallNoted.has(path)) {
      this.smsWallNoted.add(path);
      smsWallText = SMS_WALL_NOTE;
    }
    const extraNotes = [
      ...(captchaText ? [captchaText] : []),
      ...(emailWallText ? [emailWallText] : []),
      ...(smsWallText ? [smsWallText] : []),
      ...(rateLimitText ? [rateLimitText] : []),
      ...(sessionText ? [sessionText] : []),
      ...(briefText ? [briefText] : []),
      ...(totpText ? [totpText] : []),
    ];
    // Last: doesn't affect anything the model sees (view, problems)
    const { brokenData } = this.d;
    if (brokenData && !toolCtx.page.isClosed()) {
      const url = toolCtx.page.url();
      const found = await findBrokenData(toolCtx.page);
      // Short test account passwords here; the rest is masked when the trace is written (training/trace.ts)
      const mask = (t: string) => maskAccountPasswords(t, this.d.accounts);
      brokenData.record(
        mask(url),
        this.d.stepCount(),
        found.map((f) => ({ ...f, text: mask(f.text) })),
      );
    }
    // A WCAG audit once on a new page: after the view is taken, it runs in the background while the
    // model thinks (doesn't delay the step); doesn't affect what the model sees
    if (this.d.wcag && !toolCtx.page.isClosed()) this.d.wcag.start(toolCtx.page);
    return {
      problems,
      events,
      duplicates,
      trace: {
        ...(problems.length ? { pageProblems: problems } : {}),
        ...(duplicates.length ? { duplicateRequests: duplicates } : {}),
        ...(events.length ? { browserEvents: events } : {}),
        ...(notes.length ? { providerNotes: notes } : {}),
        ...(captcha ? { captcha } : {}),
        ...(captchaText ? { captchaNote: captchaText } : {}),
        ...(emailWall ? { emailWall } : {}),
        ...(emailWallText ? { emailWallNote: emailWallText } : {}),
        ...(smsWall ? { smsWall } : {}),
        ...(smsWallText ? { smsWallNote: smsWallText } : {}),
        ...(rateLimit ? { rateLimit } : {}),
        ...(rateLimitText ? { rateLimitNote: rateLimitText } : {}),
        ...(sessionDrop ? { sessionDrop } : {}),
        ...(sessionText ? { sessionNote: sessionText } : {}),
        ...(brief.length ? { briefMessages: brief } : {}),
        ...(briefText ? { briefMessagesNote: briefText } : {}),
        ...(totpEntry ? { totp: totpEntry } : {}),
        ...(totpText ? { totpNote: totpText } : {}),
      },
      // CAPTCHA, email wall and rate limit notes go after the provider notes, before the page
      // view
      blocks: observationBlocks(
        problems,
        events,
        pageView.text,
        [...notes, ...extraNotes],
        duplicates,
      ),
      pageKind: pageView.kind,
      ...(captcha ? { captcha } : {}),
      ...(emailWall ? { emailWall } : {}),
      ...(smsWall ? { smsWall } : {}),
      ...(rateLimitStop ? { rateLimitStop } : {}),
    };
  }

  /**
   * 429s the site returned since the last observation: waited out as long as the site asks
   * (Retry-After; a single wait, limited by the run budget and time limit). 429s arriving during
   * the wait are part of the same limit and aren't counted. `stop` if the limit persists in a row or
   * it can no longer wait.
   */
  private async waitOutRateLimit(): Promise<{ sighting?: RateLimitSighting; stop: boolean }> {
    const { rateLimit, scrubber, deadline } = this.d;
    // Paths come from the site: masked
    const hits = (rateLimit?.drain() ?? []).map((h) => scrubber.scrubValue(h));
    if (!rateLimit || hits.length === 0) {
      this.rateLimitStreak = 0;
      return { stop: false };
    }
    this.rateLimitStreak++;
    this.lastRateLimitPath = hits[0]!.path;
    const waitedMs = waitFor(
      hits,
      WAIT_BUDGET_MS - this.rateLimitWaitedMs,
      deadline ? deadline() - Date.now() : undefined,
    );
    if (waitedMs > 0) {
      await new Promise((r) => setTimeout(r, waitedMs));
      this.rateLimitWaitedMs += waitedMs;
      rateLimit.drain();
    }
    return {
      sighting: { hits, waitedMs },
      stop: this.rateLimitStreak >= MAX_RATE_LIMIT_STREAK || waitedMs === 0,
    };
  }

  /** The full page the model sees in the current decision (unmasked; for comparison only). */
  get currentView(): string {
    return this.lastView;
  }

  /**
   * The page the model sees in the current decision, for the training trace: always the full view;
   * if a diff went to the model, that text too (so it can be rebuilt exactly).
   */
  traceView(): { pageSnapshot: string; pageDiff?: string } {
    const { scrubber } = this.d;
    return {
      pageSnapshot: scrubber.scrub(this.lastView),
      ...(this.lastPageDiff !== undefined ? { pageDiff: scrubber.scrub(this.lastPageDiff) } : {}),
    };
  }
}
