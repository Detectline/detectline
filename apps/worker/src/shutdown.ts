/**
 * Graceful shutdown: runs in progress aren't cut off during a deploy (SIGTERM).
 *
 * 1. No new jobs are taken from the queue; running runs are awaited (`drainMs`).
 * 2. If that time isn't enough or a second signal arrives, the remaining runs are reported as "error";
 *    we don't wait for the api to close them on timeout.
 *
 * The queue may later hand out a job the stopping worker couldn't finish: the api returns 409 for a
 * started run, so it isn't run twice (report.ts, reportStarted).
 */
import type { RunResult } from "@detectline/shared";

/** Shown in the PR comment. */
export const INTERRUPTED_SUMMARY =
  "The test was interrupted by a Detectline update before it finished. Please run it again.";

type Report = (runId: string, result: RunResult) => Promise<void>;

/**
 * A running run's result is sent at most once: if a normal finish and the shutdown try to report at the
 * same time, the first one wins.
 */
export class ActiveRun {
  private sent: Promise<void> | undefined;

  constructor(
    readonly runId: string,
    private readonly send: Report,
    /** The interrupted run's steps and spending so far */
    private readonly partial: () => Pick<RunResult, "steps" | "usage" | "durationMs">,
  ) {}

  report(result: RunResult): Promise<void> {
    // A result that couldn't be sent doesn't count as sent: an "error" report must still be possible afterwards (index.ts)
    this.sent ??= this.send(this.runId, result).catch((err: unknown) => {
      this.sent = undefined;
      throw err;
    });
    return this.sent;
  }

  /** Waits for a send that started; otherwise reports the run as interrupted. */
  interrupt(): Promise<void> {
    return this.report({ ...this.partial(), status: "error", summary: INTERRUPTED_SUMMARY });
  }
}

export interface ShutdownOptions {
  /** Stops taking new jobs; resolves when running jobs finish (BullMQ Worker.close). */
  closeWorker: () => Promise<void>;
  activeRuns: ReadonlySet<ActiveRun>;
  /** The longest wait for running runs to finish */
  drainMs: number;
  /** The longest wait for reporting interrupted runs */
  reportMs: number;
  exit: (code: number) => void;
  log?: (message: string) => void;
}

/** The handler called on every signal: the first call starts draining, the second cuts the wait. */
export function createShutdown(opts: ShutdownOptions): () => Promise<void> {
  const log = opts.log ?? ((m: string) => console.log(`[worker] ${m}`));
  let running: Promise<void> | undefined;
  let stopWaiting = () => {};

  const run = async () => {
    log(`Shutting down: ${opts.activeRuns.size} runs in progress, not taking new jobs`);
    let timer: NodeJS.Timeout | undefined;
    const cut = new Promise<"cut">((resolve) => {
      stopWaiting = () => resolve("cut");
      timer = setTimeout(stopWaiting, opts.drainMs);
    });
    const closed = opts.closeWorker().then(
      () => "closed" as const,
      async (err: unknown) => {
        // Redis may be down; runs can still finish and report to the api: wait until the time is up
        log(`Couldn't close the queue: ${err instanceof Error ? err.message : String(err)}`);
        return opts.activeRuns.size > 0 ? cut : ("closed" as const);
      },
    );
    await Promise.race([closed, cut]);
    clearTimeout(timer);

    let code = 0;
    const left = [...opts.activeRuns];
    if (left.length > 0) {
      log(`Interrupting unfinished runs: ${left.map((r) => r.runId).join(", ")}`);
      let reportTimer: NodeJS.Timeout | undefined;
      const results = await Promise.race([
        Promise.allSettled(left.map((r) => r.interrupt())),
        new Promise<null>((resolve) => {
          reportTimer = setTimeout(() => resolve(null), opts.reportMs);
        }),
      ]);
      clearTimeout(reportTimer);
      if (!results || results.some((r) => r.status === "rejected")) {
        // A run that couldn't be reported is closed by the api's sweeper (sweeper.ts)
        log("Some interrupted runs couldn't be reported"
);
        code = 1;
      }
    }
    opts.exit(code);
  };

  return () => {
    if (running) stopWaiting();
    else running = run();
    return running;
  };
}
