/**
 * Work that continues after the response (processing GitHub events, posting results to the PR).
 * On shutdown (index.ts) it's awaited after HTTP requests finish; otherwise it would be cut off
 * during a deploy (e.g. a GitHub event counted as received but the PR comment never written).
 */
const pending = new Set<Promise<unknown>>();

export function trackBackground<T>(work: Promise<T>): Promise<T> {
  pending.add(work);
  const done = () => pending.delete(work);
  work.then(done, done);
  return work;
}

/** Waits at most ms for running work to finish. */
export async function drainBackground(ms: number): Promise<void> {
  if (pending.size === 0) return;
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    Promise.allSettled([...pending]),
    new Promise((r) => {
      timer = setTimeout(r, ms);
    }),
  ]);
  clearTimeout(timer);
}

export const backgroundCount = () => pending.size;

/** Runs work after the response; a failure is logged and doesn't affect the request. */
export function inBackground(
  log: { error: (obj: object, msg: string) => void },
  what: string,
  fn: () => Promise<unknown>,
) {
  void trackBackground(fn()).catch((err: unknown) =>
    log.error({ err }, `Background work failed (${what})`),
  );
}
