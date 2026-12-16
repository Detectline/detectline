/**
 * Self-healing step cache.
 *
 * How it works:
 * 1. The action steps (`goto`, `click`, `fill`, `get_test_card`) of a run that finished `passed` are saved
 *    by flow key (`flowKey`) (the `finish` decision is never cached).
 * 2. In later runs the saved action steps are first replayed with Playwright without going to the model (0 tokens).
 * 3. If all actions succeed, the last page view is shown to the model once and only the final verification
 *    (`finish`) decision is asked for; model calls drop 80-90% without missing price/logic bugs on the page.
 * 4. If an intermediate step breaks (e.g. a button name changed in the PR) control goes to the model at that
 *    point; if the run still ends `passed`, the new sequence of successful steps overwrites the cache (self-healing).
 *
 * Reliability:
 * - A record is replayed only after MIN_CONSISTENT_PASSES (2) passing runs in a row produced the same step
 *   sequence; if the sequence changes the counter restarts at 1 (`lookup`, `miss: "unconfirmed"` if short).
 * - Each step records which page it was taken on in the recorded run (`path`); during replay, if the page
 *   differs or the target control isn't on the page, the step isn't replayed and the model takes over (agent/replay.ts).
 *
 * Architectural limit: the worker doesn't connect to PostgreSQL, so the cache lives in Redis (in memory for
 * the queue-less `try.ts` or test scenarios).
 */
import { createHash } from "node:crypto";
import type { Redis } from "ioredis";
import type { RunJob } from "@detectline/shared";
import { isSensitiveField } from "../agent/tools";

export interface CachedStep {
  tool: string;
  input: Record<string, unknown>;
  /** The path of the page before the step was taken in the recorded run (no query string). */
  path?: string;
}

/** Number of consistent passing runs in a row required for replay. */
export const MIN_CONSISTENT_PASSES = 2;

export interface StepCacheLookup {
  /** Steps to replay; null if there's no record or it isn't confirmed yet. */
  steps: CachedStep[] | null;
  /** Number of passing runs in a row that produced the same sequence (if there's a record). */
  passes?: number;
  /** Why no steps were returned. */
  miss?: "no_entry" | "unconfirmed";
}

export interface StepCache {
  /** Steps to replay (confirmed records only). */
  get(flowKey: string): Promise<CachedStep[] | null>;
  save(flowKey: string, steps: CachedStep[]): Promise<void>;
  /** get + the record's status (counter, reason for none); for caches that don't implement it the loop falls back to get. */
  lookup?(flowKey: string): Promise<StepCacheLookup>;
}

/** The stored record: steps, the number of passing runs in a row with the same sequence and the sequence's hash. */
interface CacheRecord {
  v: 2;
  steps: CachedStep[];
  passes: number;
  signature: string;
}

/** Hash of the step sequence: tool + input (page paths don't count; the same sequence on a different path is the same). */
export function stepsSignature(steps: CachedStep[]): string {
  return createHash("sha256")
    .update(JSON.stringify(steps.map((s) => [s.tool, s.input])))
    .digest("hex")
    .slice(0, 32);
}

/** The previous record and the new passing run's sequence: the counter goes up if they match, otherwise restarts at 1. */
export function nextRecord(previous: CacheRecord | null, steps: CachedStep[]): CacheRecord {
  const signature = stepsSignature(steps);
  const passes = previous?.signature === signature ? Math.min(previous.passes + 1, 99) : 1;
  return { v: 2, steps, passes, signature };
}

function toLookup(record: CacheRecord | null): StepCacheLookup {
  if (!record) return { steps: null, miss: "no_entry" };
  if (record.passes < MIN_CONSISTENT_PASSES) {
    return { steps: null, passes: record.passes, miss: "unconfirmed" };
  }
  return { steps: record.steps, passes: record.passes };
}

/** The page path (without query string and fragment); "/" if it can't be parsed. */
export function pagePathOf(url: string): string {
  try {
    return new URL(url).pathname.slice(0, 300) || "/";
  } catch {
    return "/";
  }
}

/**
 * Normalizes a step before caching it and checks whether it's safe:
 * - `finish` is never cached.
 * - Sensitive `fill` steps (password, card, CVC, OTP etc.) are never cached, so no plain text stays in
 *   Redis (returns `null`).
 * - For `goto` steps, if the address belongs to the current preview's own origin only the relative path
 *   (`/cart?x=1`) is stored; so when a later PR opens on a different preview address it goes to the new
 *   preview, not the old PR's site.
 */
export function normalizeCachedStep(
  tool: string,
  input: Record<string, unknown>,
  baseUrl: string,
  sensitive?: boolean,
  /** The path of the page before the step was taken (for the page check during replay). */
  pagePath?: string,
): CachedStep | null {
  const step = normalizeStepInput(tool, input, baseUrl, sensitive);
  return step && pagePath !== undefined ? { ...step, path: pagePath } : step;
}

function normalizeStepInput(
  tool: string,
  input: Record<string, unknown>,
  baseUrl: string,
  sensitive?: boolean,
): CachedStep | null {
  // look only looks; it isn't an action to replay
  if (tool === "finish" || tool === "look") return null;
  if (sensitive) return null;

  if (tool === "fill" && isSensitiveField(String(input.name ?? ""))) {
    return null;
  }

  if (tool === "goto" && typeof input.url === "string") {
    try {
      const base = new URL(baseUrl);
      const target = new URL(input.url, base);
      const storedUrl =
        target.origin === base.origin
          ? `${target.pathname}${target.search}${target.hash}` || "/"
          : target.toString();
      return { tool, input: { ...input, url: storedUrl } };
    } catch {
      return { tool, input: { ...input } };
    }
  }

  return { tool, input: { ...input } };
}

/**
 * The preview address (`pr-42-xxx.vercel.app`) can change on every PR, so instead of the full URL the key
 * is built from the GitHub repository name (`owner/repo`) if any, otherwise the target `host`, plus the
 * SHA-256 of the flow instructions. On mobile runs the device goes into the key too: clicks recorded on
 * desktop land in the wrong place on a phone (different layout, menu button). The desktop key stays as before.
 */
export function buildFlowCacheKey(job: RunJob): string {
  const scope = job.github?.repo
    ? job.github.repo.trim().toLowerCase()
    : new URL(job.baseUrl).host.toLowerCase();

  // Standing team instructions change the flow: they go into the key if present (old keys stay the same otherwise)
  const team = (job.teamInstructions ?? []).map((t) => t.trim()).filter(Boolean);
  const normalizedFlow =
    `${job.flow.name.trim().toLowerCase()}\n${job.flow.instructions.trim()}` +
    (team.length ? `\n${team.join("\n")}` : "");
  const digest = createHash("sha256").update(normalizedFlow).digest("hex").slice(0, 16);
  const device = job.device && job.device !== "desktop" ? `:${job.device}` : "";
  return `dl:stepcache:${scope}:${digest}${device}`;
}

/** The stored value: a new record or an old plain array (an old array counts as one run). */
function parseRecord(raw: unknown): CacheRecord | null {
  if (isValidCachedSteps(raw)) {
    return { v: 2, steps: raw, passes: 1, signature: stepsSignature(raw) };
  }
  if (
    raw != null &&
    typeof raw === "object" &&
    (raw as CacheRecord).v === 2 &&
    isValidCachedSteps((raw as CacheRecord).steps) &&
    typeof (raw as CacheRecord).passes === "number" &&
    typeof (raw as CacheRecord).signature === "string"
  ) {
    return raw as CacheRecord;
  }
  return null;
}

function isValidCachedSteps(raw: unknown): raw is CachedStep[] {
  return (
    Array.isArray(raw) &&
    raw.every(
      (item) =>
        item != null &&
        typeof item === "object" &&
        typeof (item as CachedStep).tool === "string" &&
        (item as CachedStep).input != null &&
        typeof (item as CachedStep).input === "object",
    )
  );
}

/**
 * Redis-backed step cache.
 * Redis access errors don't stop the run (`fail-open`); it returns `null` and falls back to the normal model loop.
 */
export class RedisStepCache implements StepCache {
  private readonly redis: Redis;
  private readonly ttlSeconds: number;

  constructor(redis: Redis, ttlSeconds: number = 7 * 24 * 60 * 60) {
    this.redis = redis;
    this.ttlSeconds = ttlSeconds;
  }

  private async read(flowKey: string): Promise<CacheRecord | null> {
    try {
      const raw = await this.redis.get(flowKey);
      return raw ? parseRecord(JSON.parse(raw)) : null;
    } catch {
      return null;
    }
  }

  async lookup(flowKey: string): Promise<StepCacheLookup> {
    return toLookup(await this.read(flowKey));
  }

  async get(flowKey: string): Promise<CachedStep[] | null> {
    return (await this.lookup(flowKey)).steps;
  }

  async save(flowKey: string, steps: CachedStep[]): Promise<void> {
    if (steps.length === 0) return;
    try {
      const record = nextRecord(await this.read(flowKey), steps);
      await this.redis.set(flowKey, JSON.stringify(record), "EX", this.ttlSeconds);
    } catch {
      // A cache write error shouldn't break the actual test result
    }
  }
}

/** In-memory step cache (for unit tests and local runs without Redis). */
export class MemoryStepCache implements StepCache {
  private readonly store = new Map<string, CacheRecord>();

  async lookup(flowKey: string): Promise<StepCacheLookup> {
    const found = toLookup(this.store.get(flowKey) ?? null);
    return found.steps ? { ...found, steps: copySteps(found.steps) } : found;
  }

  async get(flowKey: string): Promise<CachedStep[] | null> {
    return (await this.lookup(flowKey)).steps;
  }

  async save(flowKey: string, steps: CachedStep[]): Promise<void> {
    if (steps.length === 0) return;
    this.store.set(flowKey, nextRecord(this.store.get(flowKey) ?? null, copySteps(steps)));
  }
}

const copySteps = (steps: CachedStep[]): CachedStep[] =>
  steps.map((s) => ({ ...s, input: { ...s.input } }));
