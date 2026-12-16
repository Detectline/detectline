/**
 * A shared gate for the model provider's rate limit. The limit is per account and model; if running
 * tests each retry unaware of the others, they all get 429 at once and the retries keep the limit full.
 *
 * - On a 429 everyone using that model waits as long as the provider says, then the gate opens
 *   gradually: first a single call, doubling with each success.
 * - Remaining quota headers in responses are tracked; if the quota won't be enough the call waits
 *   before getting a 429.
 * - "Closed until" is shared with other workers through Redis. Without Redis the gate only works in
 *   this process; runs aren't affected.
 */

/** The message the customer sees. */
export class ModelCapacityError extends Error {
  override name = "ModelCapacityError";
  constructor(options?: ErrorOptions) {
    super(
      "The AI model provider was over capacity, so this test could not be completed. Please run it again in a few minutes.",
      options,
    );
  }
}

/** Wait when the provider gives no time: 2, 4, 8, 16, 30 s. */
const BASE_PAUSE_MS = 2_000;
const MAX_PAUSE_MS = 30_000;
/** During gradual opening the limit lifts once this many concurrent calls are reached. */
const FULLY_OPEN_AT = 16;
/** How often at most the wait left by other workers is read. */
const SHARED_CHECK_MS = 1_000;
const SHARED_TIMEOUT_MS = 500;

/** Where the wait is shared between workers. */
export interface SharedPause {
  /** Remaining wait (ms); 0 if no wait. */
  remainingMs(model: string): Promise<number>;
  /** Extends the wait; leaves a longer record alone. */
  extend(model: string, ms: number): Promise<void>;
}

type HeaderSource = { get(name: string): string | null };

/** Buckets tracked from quota headers and a call's estimated share (until the first response). */
const BUCKETS = { "input-tokens": 3_000, "output-tokens": 300, requests: 1 } as const;
type BucketName = keyof typeof BUCKETS;
const BUCKET_NAMES = Object.keys(BUCKETS) as BucketName[];

interface Bucket {
  limit: number;
  remaining: number;
  at: number;
}

interface Waiter {
  expiresAt: number;
  resolve: (permit: Permit) => void;
  reject: (err: Error) => void;
}

export interface Permit {
  /** The call got a response: the remaining quota and tokens spent are applied to the gate. */
  succeeded(headers: HeaderSource, usage: { input: number; output: number }): void;
  /** The call got a 429: the gate closes for `retryAfterMs` (or an increasing time). */
  rateLimited(retryAfterMs: number | undefined): void;
  /** The call ended for another reason. */
  failed(): void;
}

export class ModelGate {
  private closedUntil = 0;
  private maxInFlight = Infinity;
  private inFlight = 0;
  private strikes = 0;
  /** When it last closed: 429s of calls started before this are from the same event. */
  private closedAt = -1;
  private sequence = 0;
  private lastSharedCheck = -Infinity;
  private waiters: Waiter[] = [];
  private timer: NodeJS.Timeout | undefined;
  private readonly buckets = new Map<BucketName, Bucket>();
  private readonly cost: Record<BucketName, number> = { ...BUCKETS };

  constructor(
    private readonly model: string,
    private readonly shared: () => SharedPause | null = () => null,
  ) {}

  /** Time left until the gate opens (429 wait); other workers' waits included. */
  async closedForMs(): Promise<number> {
    await this.readShared();
    return Math.max(0, this.closedUntil - Date.now());
  }

  /**
   * Permission to call. Throws ModelCapacityError without waiting if it clearly can't be given within
   * `maxWaitMs`, or when the time runs out. Every permit must be released with one of the Permit methods.
   */
  async acquire(maxWaitMs: number): Promise<Permit> {
    const expiresAt = Date.now() + maxWaitMs;
    await this.readShared();
    return new Promise<Permit>((resolve, reject) => {
      this.waiters.push({ expiresAt, resolve, reject });
      this.pump();
    });
  }

  private start(): Permit {
    this.inFlight += 1;
    const sequence = ++this.sequence;
    const now = Date.now();
    for (const name of this.buckets.keys()) {
      const b = this.refilled(name, now);
      this.buckets.set(name, { ...b, remaining: b.remaining - this.cost[name] });
    }
    let released = false;
    const release = (apply: () => void) => {
      if (released) return;
      released = true;
      this.inFlight -= 1;
      apply();
      this.pump();
    };
    return {
      succeeded: (headers, usage) =>
        release(() => {
          // A success of a call started before the close doesn't show the limit has lifted
          if (sequence > this.closedAt) {
            this.strikes = 0;
            this.maxInFlight *= 2;
            if (this.maxInFlight >= FULLY_OPEN_AT) this.maxInFlight = Infinity;
          }
          this.cost["input-tokens"] = this.cost["input-tokens"] * 0.8 + usage.input * 0.2;
          this.cost["output-tokens"] = this.cost["output-tokens"] * 0.8 + usage.output * 0.2;
          this.readQuota(headers);
        }),
      rateLimited: (retryAfterMs) =>
        release(() => {
          const sameEvent = sequence <= this.closedAt;
          if (!sameEvent) {
            this.strikes += 1;
            this.closedAt = this.sequence;
          }
          const backoff = Math.min(BASE_PAUSE_MS * 2 ** (this.strikes - 1), MAX_PAUSE_MS);
          if (sameEvent && retryAfterMs === undefined) return;
          const ms = Math.max(retryAfterMs ?? backoff, 100);
          this.close(ms);
          if (!sameEvent) {
            console.warn(
              `[worker] Model rate limit (${this.model}): waiting ${Math.ceil(ms / 1000)} s`
,
            );
          }
          void this.writeShared(ms);
        }),
      failed: () => release(() => {}),
    };
  }

  private close(ms: number): void {
    this.closedUntil = Math.max(this.closedUntil, Date.now() + ms);
    this.maxInFlight = 1;
    this.buckets.clear();
  }

  /** The bucket refills continuously (`limit` per minute); the part refilled since the last response is added. */
  private refilled(name: BucketName, now: number): Bucket {
    const b = this.buckets.get(name)!;
    const remaining = Math.min(b.limit, b.remaining + ((now - b.at) * b.limit) / 60_000);
    return { limit: b.limit, remaining, at: now };
  }

  private readQuota(headers: HeaderSource): void {
    const read = (key: string) => {
      const raw = headers.get(`anthropic-ratelimit-${key}`);
      const n = raw === null || raw === "" ? NaN : Number(raw);
      return Number.isFinite(n) && n >= 0 ? n : undefined;
    };
    for (const name of BUCKET_NAMES) {
      const limit = read(`${name}-limit`);
      const remaining = read(`${name}-remaining`);
      if (!limit || remaining === undefined) continue;
      // Calls in progress may not be reflected in this number yet
      this.buckets.set(name, {
        limit,
        remaining: remaining - this.inFlight * this.cost[name],
        at: Date.now(),
      });
    }
  }

  /** How long to wait before a call starts; 0 means it can start. */
  private waitMs(now: number): number {
    let wait = Math.max(0, this.closedUntil - now);
    for (const name of this.buckets.keys()) {
      const b = this.refilled(name, now);
      const missing = Math.min(this.cost[name], b.limit) - b.remaining;
      if (missing > 0) wait = Math.max(wait, Math.ceil((missing * 60_000) / b.limit));
    }
    return wait;
  }

  private pump(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    const now = Date.now();
    // A call that would time out before the gate opens doesn't wait for nothing (so it doesn't hold the browser and the queue)
    this.waiters = this.waiters.filter((w) => {
      const fits = w.expiresAt >= Math.max(now, this.closedUntil);
      if (!fits) w.reject(new ModelCapacityError());
      return fits;
    });
    while (this.waiters.length > 0 && this.inFlight < this.maxInFlight) {
      if (this.waitMs(Date.now()) > 0) break;
      this.waiters.shift()!.resolve(this.start());
    }
    if (this.waiters.length === 0) return;
    const nextExpiry = Math.min(...this.waiters.map((w) => w.expiresAt)) - now + 1;
    const wait = this.inFlight < this.maxInFlight ? this.waitMs(Date.now()) : Infinity;
    this.timer = setTimeout(() => this.pump(), Math.max(1, Math.min(nextExpiry, wait)));
  }

  private async readShared(): Promise<void> {
    const shared = this.shared();
    const now = Date.now();
    if (!shared || now - this.lastSharedCheck < SHARED_CHECK_MS) return;
    this.lastSharedCheck = now;
    const ms = await withTimeout(shared.remainingMs(this.model), 0);
    // Our own wait may read back slightly differently; applied only if noticeably longer
    if (ms > 0 && Date.now() + ms > this.closedUntil + 250) {
      this.closedAt = this.sequence;
      this.close(ms);
      this.pump();
    }
  }

  private async writeShared(ms: number): Promise<void> {
    const shared = this.shared();
    if (shared) await withTimeout(shared.extend(this.model, ms), undefined);
  }
}

/** No waiting if Redis is slow or errors. */
async function withTimeout<T>(work: Promise<T>, fallback: T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), SHARED_TIMEOUT_MS);
  });
  try {
    return await Promise.race([work.catch(() => fallback), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** The part of ioredis that's used. */
interface PauseRedis {
  status: string;
  pttl(key: string): Promise<number>;
  set(key: string, value: string, px: "PX", ms: number): Promise<unknown>;
}

/** Stored as a duration (TTL): clock differences between servers don't change the wait. */
export class RedisSharedPause implements SharedPause {
  constructor(private readonly redis: PauseRedis) {}

  private key(model: string): string {
    return `detectline:model-pause:${model}`;
  }

  async remainingMs(model: string): Promise<number> {
    // Without a connection, commands shouldn't queue up and run later
    if (this.redis.status !== "ready") return 0;
    return Math.max(0, await this.redis.pttl(this.key(model)));
  }

  async extend(model: string, ms: number): Promise<void> {
    if ((await this.remainingMs(model)) >= ms || this.redis.status !== "ready") return;
    await this.redis.set(this.key(model), "1", "PX", Math.ceil(ms));
  }
}

let sharedPause: SharedPause | null = null;
export function setSharedPause(shared: SharedPause | null): void {
  sharedPause = shared;
}

const gates = new Map<string, ModelGate>();
/** The model's gate in this process. */
export function modelGate(model: string): ModelGate {
  let gate = gates.get(model);
  if (!gate) {
    gate = new ModelGate(model, () => sharedPause);
    gates.set(model, gate);
  }
  return gate;
}

/** Waits at most `maxMs` for the gate to open before a job starts. */
export async function waitForModel(model: string, maxMs: number): Promise<void> {
  const until = Date.now() + maxMs;
  for (;;) {
    const now = Date.now();
    const wait = Math.min(await modelGate(model).closedForMs(), until - now);
    if (wait <= 0) return;
    await new Promise((r) => setTimeout(r, wait));
  }
}

/**
 * Time a run waited on the rate limit. The wait is added to the run's time, but at most `maxExtraMs`:
 * the run must finish before the api closes it with its own timeout.
 */
export class WaitBudget {
  private used = 0;

  /** `endsAt`: when the run would end without any waiting. */
  constructor(
    private readonly endsAt: number,
    private readonly maxExtraMs: number,
  ) {}

  get waitedMs(): number {
    return this.used;
  }

  /** The run's current time limit. */
  get deadline(): number {
    return this.endsAt + Math.min(this.used, this.maxExtraMs);
  }

  /** The extension wasn't enough: if the run couldn't finish, the reason is the wait, not the test. */
  get exhausted(): boolean {
    return this.used >= this.maxExtraMs;
  }

  /** How much longer it can wait. */
  get remainingMs(): number {
    return Math.max(0, this.endsAt + this.maxExtraMs - Date.now());
  }

  add(ms: number): void {
    this.used += ms;
  }
}
