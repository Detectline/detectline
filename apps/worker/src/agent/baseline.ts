/**
 * Base environment comparison: if a failed run's problem reproduced on the PR's preview (reproduce.ts:
 * reproduced / partial), the same steps are also replayed without asking the model (0 tokens) in a clean
 * browser on RunJob.baselineUrl (the preview of the PR's target branch). If the problem's evidence shows up
 * there too, the problem existed before the PR ("preexisting"); if none does, the PR introduced it ("introduced").
 *
 * - The evidence comparison is the same as reproduction (failed checks, JS errors / 5xx, visual problems,
 *   unusable controls); the replay is reproduce.ts itself, only the address differs.
 * - In goto steps, absolute addresses to the preview's own address are mapped to the base address;
 *   relative addresses already resolve against base. Test accounts and preview access (Vercel secret,
 *   basic auth) are used on the base address too: it's the same project's environment.
 * - If an action doesn't work on base (different page, no account) the result is "inconclusive"; it isn't
 *   blamed on the PR.
 * - Doesn't change the run's result, the PR result or usage; never throws (fail-open). The result goes to
 *   RunResult.baseline and the training trace (reward signal). Used by agent/loop.ts.
 *
 * BASELINE_COMPARE_ENABLED=false turns it off; it never runs without RunJob.baselineUrl.
 */
import type { RunBaseline, RunReproduction } from "@detectline/shared";
import type { RecordedCall } from "./clean-session";

const originOf = (url: string): string | null => {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
};

/**
 * Moves the steps to the base address: absolute addresses in goto pointing at the preview's own address are
 * mapped to the base address (path, query and # stay). gotos to other addresses stay as they are.
 */
export function rebaseCalls(
  calls: RecordedCall[],
  runBaseUrl: string,
  baselineUrl: string,
): RecordedCall[] {
  const from = originOf(runBaseUrl);
  const to = originOf(baselineUrl);
  if (!from || !to) return calls;
  return calls.map((call) => {
    if (call.tool !== "goto" || typeof call.input.url !== "string") return call;
    // Relative addresses already resolve against the base address
    let target: URL;
    try {
      target = new URL(call.input.url);
    } catch {
      return call;
    }
    if (target.origin !== from) return call;
    return {
      ...call,
      input: { ...call.input, url: `${to}${target.pathname}${target.search}${target.hash}` },
    };
  });
}

/** Converts the result of the replay on base into a comparison result. */
export function baselineFromReplay(replay: RunReproduction): RunBaseline {
  switch (replay.status) {
    case "reproduced":
      return { status: "preexisting", replay };
    case "not_reproduced":
      return { status: "introduced", replay };
    case "partial":
      return { status: "partial", replay };
    default:
      return { status: "inconclusive", reason: replay.reason ?? "error", replay };
  }
}

export interface BaselineDeps {
  /** The PR's preview (the run's address). */
  runBaseUrl: string;
  /** The base branch's preview. */
  baselineUrl: string;
  calls: RecordedCall[];
  /** The problem's reproduction on the PR's preview; reproduction is off without it. */
  reproduction: RunReproduction | undefined;
  /** Replays the steps at the given address in a clean browser (reproduceFailure). */
  replay: (calls: RecordedCall[], baseUrl: string) => Promise<RunReproduction>;
}

/** Checks whether the problem exists in the base environment too; never throws. */
export async function compareBaseline(d: BaselineDeps): Promise<RunBaseline> {
  const from = originOf(d.runBaseUrl);
  const to = originOf(d.baselineUrl);
  if (!to) return { status: "inconclusive", reason: "error" };
  if (from === to) return { status: "inconclusive", reason: "same_origin" };
  // Looking on base for a problem that didn't reproduce consistently on the preview tells nothing
  const confirmed = d.reproduction?.status === "reproduced" || d.reproduction?.status === "partial";
  if (!confirmed) return { status: "inconclusive", reason: "unconfirmed" };
  try {
    const replay = await d.replay(rebaseCalls(d.calls, d.runBaseUrl, d.baselineUrl), d.baselineUrl);
    return baselineFromReplay(replay);
  } catch {
    return { status: "inconclusive", reason: "error" };
  }
}
