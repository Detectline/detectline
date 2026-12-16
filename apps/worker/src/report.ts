/**
 * worker -> api status reports (/internal/runs/:id/*, x-internal-token).
 */
import { readFile, stat } from "node:fs/promises";
import type { RunResult, RunTrainingTrace } from "@detectline/shared";
import { env } from "./env";
import { serializeTrainingTraceJsonl } from "./training/trace";

/** The largest video uploaded to the api (a 5-minute run is typically well under it). */
export const MAX_VIDEO_BYTES = 50 * 1024 * 1024;

async function post(path: string, body: unknown): Promise<Response> {
  return fetch(`${env.apiUrl}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-internal-token": env.internalToken,
    },
    body: JSON.stringify(body),
  });
}

/** ~60 s in total: the api restarting during a deploy takes a few seconds. */
export const RETRY_DELAYS_MS: readonly number[] = [500, 1_000, 2_000, 4_000, 8_000, 15_000, 30_000];

/** The connection never opened: the request didn't reach the api, so resending is safe. */
const NOT_SENT_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
]);

function wasNotSent(err: unknown): boolean {
  const code = ((err as { cause?: { code?: unknown } } | null)?.cause ?? {}).code;
  return typeof code === "string" && NOT_SENT_CODES.has(code);
}

/** Retries only on network errors; every response from the api (4xx, 5xx) is returned as is. */
async function postWithRetry(
  path: string,
  body: unknown,
  retryable: (err: unknown) => boolean,
  delaysMs: readonly number[],
): Promise<Response> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await post(path, body);
    } catch (err) {
      const delay = delaysMs[attempt];
      if (delay === undefined || !retryable(err)) throw err;
      console.warn(`[worker] couldn't reach the api, retrying in ${delay} ms: ${path}`);
      await new Promise((r) => setTimeout(r, delay));
    }
  }
}

/**
 * Reports to the api that the run started (W3).
 *
 * If the worker crashes and BullMQ requeues the job, the api returns `409 Conflict` for a run whose
 * status isn't `queued`, so the same run isn't run twice. In that case `false` is returned and the
 * worker silently drops the job without calling `runFlow`.
 *
 * Only retried if the connection couldn't open: if the request was processed and its response lost, a
 * second attempt would get 409 and the run would stay "running" without ever running.
 */
export async function reportStarted(
  runId: string,
  delaysMs: readonly number[] = RETRY_DELAYS_MS,
): Promise<boolean> {
  const path = `/internal/runs/${runId}/started`;
  const res = await postWithRetry(path, {}, wasNotSent, delaysMs);
  if (res.status === 409) return false;
  if (!res.ok) throw new Error(`api ${path} -> ${res.status}`);
  return true;
}

/**
 * Reports the run's result to the api. Retried on every network error: the api writes the result only
 * once to a "running" run, so if it was already written the second request gets 409.
 */
export async function reportResult(
  runId: string,
  result: RunResult,
  delaysMs: readonly number[] = RETRY_DELAYS_MS,
): Promise<void> {
  const path = `/internal/runs/${runId}/result`;
  const res = await postWithRetry(path, result, () => true, delaysMs);
  // 409: the run is no longer "running" (e.g. the api closed it on timeout). The result isn't written
  // but the tokens spent are recorded on the api side; not an error for the worker.
  if (res.status === 409) {
    console.warn(`[worker] ${runId} result not accepted (the run is no longer running)`);
    return;
  }
  if (!res.ok) throw new Error(`api ${path} -> ${res.status}`);
}

/**
 * Uploads the PNG screenshot taken on failure to the api and returns the `screenshotKey`. If the upload
 * fails it logs a warning but doesn't block reporting the test result.
 */
export async function uploadScreenshot(
  runId: string,
  stepIndex: number,
  png: Buffer,
): Promise<string | undefined> {
  const path = `/internal/runs/${runId}/screenshots?step=${stepIndex}`;
  try {
    const res = await fetch(`${env.apiUrl}${path}`, {
      method: "POST",
      headers: {
        "content-type": "image/png",
        "x-internal-token": env.internalToken,
      },
      body: new Uint8Array(png),
    });
    if (!res.ok) {
      console.warn(`[worker] couldn't upload the screenshot (${res.status}): ${path}`);
      return undefined;
    }
    const data = (await res.json()) as { screenshotKey?: string };
    return data.screenshotKey;
  } catch (err) {
    console.warn(`[worker] screenshot upload error:`, err);
    return undefined;
  }
}

/**
 * Uploads the run's masked video (WebM) to the api and returns the `videoKey`. Called after the result
 * is reported to the PR. If the api doesn't support the endpoint yet (404), the file is too large or
 * there's a network error, it logs a warning; doesn't affect the run's result.
 */
export async function uploadRunVideo(runId: string, filePath: string): Promise<string | undefined> {
  const path = `/internal/runs/${runId}/video`;
  try {
    const { size } = await stat(filePath);
    if (size === 0) return undefined;
    if (size > MAX_VIDEO_BYTES) {
      console.warn(`[worker] video too large, not uploaded (${size} bytes): ${path}`);
      return undefined;
    }
    const res = await fetch(`${env.apiUrl}${path}`, {
      method: "POST",
      headers: {
        "content-type": "video/webm",
        "x-internal-token": env.internalToken,
      },
      body: new Uint8Array(await readFile(filePath)),
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) {
      console.warn(`[worker] couldn't upload the video (${res.status}): ${path}`);
      return undefined;
    }
    const data = (await res.json().catch(() => ({}))) as { videoKey?: string };
    return data.videoKey;
  } catch (err) {
    console.warn(`[worker] video upload error:`, err);
    return undefined;
  }
}

/**
 * Uploads the masked training trace (JSONL) for the fine-tuning dataset to the api and returns the
 * `traceKey`. If the api doesn't support the endpoint yet or there's a temporary network error, it
 * logs a warning but doesn't block reporting the test result.
 */
export async function uploadTrainingTrace(
  runId: string,
  trace: RunTrainingTrace,
): Promise<string | undefined> {
  const path = `/internal/runs/${runId}/trace`;
  try {
    const res = await fetch(`${env.apiUrl}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/x-ndjson",
        "x-internal-token": env.internalToken,
      },
      body: serializeTrainingTraceJsonl(trace),
      // The result was already reported; if the upload hangs the worker can move to the next job
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) {
      console.warn(`[worker] couldn't upload the training trace (${res.status}): ${path}`);
      return undefined;
    }
    const data = (await res.json()) as { traceKey?: string };
    return data.traceKey;
  } catch (err) {
    console.warn(`[worker] training trace upload error:`, err);
    return undefined;
  }
}
