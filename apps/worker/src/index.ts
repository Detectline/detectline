/**
 * Worker entry point: listens to the queue, runs the agent for each job and reports the result to the
 * api.
 */
import { rm } from "node:fs/promises";
import { hostname } from "node:os";
import path from "node:path";
import { fetchModelKey, fetchRunAccess, NO_MODEL_KEY_SUMMARY } from "./access";
import { assertRequiredEnv, env } from "./env";

import { Worker } from "bullmq";
import { Redis } from "ioredis";
import {
  MODEL_ID,
  QUEUE_NAME,
  RunJob,
  type RunTrainingTrace,
  type StepResult,
  WORKER_HEARTBEAT_PREFIX,
  WORKER_HEARTBEAT_TTL_SECONDS,
  type WorkerHeartbeat,
} from "@detectline/shared";
import { RedisSharedPause, setSharedPause, waitForModel } from "./agent/model-gate";
import { UsageMeter } from "./agent/usage";
import { RedisStepCache } from "./cache/step-cache";
import {
  reportResult,
  reportStarted,
  uploadRunVideo,
  uploadScreenshot,
  uploadTrainingTrace,
} from "./report";
import { scrubSensitiveText } from "./privacy/scrub";
import { defangStep, linkHosts } from "./agent/links";
import { runInProcess } from "./run-process";
import { ActiveRun, createShutdown } from "./shutdown";

// Don't take jobs with missing settings: stop at startup instead of picking up a job and dropping it.
// (docker compose restarts it; the missing variable shows in the log.)
try {
  assertRequiredEnv();
} catch (err) {
  console.error(`[worker] Couldn't start: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}

const connection = new Redis(env.redisUrl, { maxRetriesPerRequest: null });
setSharedPause(new RedisSharedPause(connection));
const stepCache = new RedisStepCache(connection, env.stepCacheTtlSeconds);

// Runs to await or interrupt on shutdown (shutdown.ts)
const activeRuns = new Set<ActiveRun>();

const worker = new Worker<RunJob>(
  QUEUE_NAME,
  async (job) => {
    const data = RunJob.parse(job.data);
    // The model the customer picked (repository setting); ANTHROPIC_MODEL if none
    const model = data.model ? MODEL_ID[data.model] : env.model;
    // No test starts while the model's rate limit is full: it waits in the queue without its time running
    await waitForModel(model, env.modelWaitBeforeStartMs);
    // If the run already started (409), don't run it again (W3)
    const started = await reportStarted(data.runId);
    if (!started) return;

    // The token meter and step list are created outside, so even on an unexpected error (`error`) the
    // steps taken and tokens spent so far are reported to the api.
    const meter = new UsageMeter(model);
    const steps: StepResult[] = [];
    // If the run is cut short (error, shutdown), non-preview addresses in the steps sent to the api
    // aren't clickable either (agent/links.ts); runFlow does this for a normal result
    const linkAllowed = linkHosts([data.baseUrl]);
    const publicSteps = () => steps.map((s) => defangStep(s, linkAllowed));
    const startedAt = Date.now();
    let pendingTrace: RunTrainingTrace | undefined;
    // Masked video: written to a temporary directory per run; only videos of runs that found a problem
    // or couldn't finish are uploaded after the result goes to the PR; the directory is always deleted.
    const videoDir = env.runVideoEnabled ? path.join(env.runVideoDir, data.runId) : undefined;
    let pendingVideo: string | undefined;
    const uploadPendingVideo = async () => {
      if (pendingVideo) await uploadRunVideo(data.runId, pendingVideo);
    };

    const active = new ActiveRun(data.runId, reportResult, () => ({
      steps: publicSteps(),
      usage: meter.snapshot(),
      durationMs: Date.now() - startedAt,
    }));
    activeRuns.add(active);

    try {
      // The team's Anthropic key; without one the test can't run
      const apiKey = await fetchModelKey(data.runId);
      if (!apiKey) {
        await active.report({
          status: "error",
          summary: NO_MODEL_KEY_SUMMARY,
          steps: [],
          usage: meter.snapshot(),
          durationMs: Date.now() - startedAt,
        });
        return;
      }
      // For GitHub runs, the repository's Vercel secret and test accounts (kept in memory)
      const access = data.github ? await fetchRunAccess(data.runId) : undefined;
      const result = await runInProcess({
        job: data,
        meter,
        steps,
        stepCache: env.stepCacheEnabled ? stepCache : null,
        apiKey,
        hardLimitMs: env.runHardLimitMs,
        // If the customer opted this repository out of training data, no trace is collected
        ...(data.trainingOptOut ? { collectTrainingTrace: false } : {}),
        ...(access ? { access } : {}),
        ...(videoDir ? { videoDir } : {}),
        onEvent: async (event) => {
          // A temporary Redis error in live event sending shouldn't drop the actual test run
          try {
            await job.updateProgress(event as object);
          } catch (err) {
            console.warn(`[worker] updateProgress error (${data.runId}):`, err);
          }
        },
        onScreenshot: (stepIndex, png) => uploadScreenshot(data.runId, stepIndex, png),
        // The trace is only kept during the run; uploaded after the result goes to the PR
        onTrainingTrace: (trace) => {
          pendingTrace = trace;
        },
        onVideo: (file) => {
          pendingVideo = file;
        },
      });
      await active.report(result);
      if (pendingTrace) await uploadTrainingTrace(data.runId, pendingTrace);
      await uploadPendingVideo();
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      await active.report({
        status: "error",
        summary: scrubSensitiveText(rawMsg),
        steps: publicSteps(),
        usage: meter.snapshot(),
        durationMs: Date.now() - startedAt,
      });
      // runFlow may have prepared the trace before throwing; error runs are training data too
      if (pendingTrace) await uploadTrainingTrace(data.runId, pendingTrace);
      await uploadPendingVideo();
      throw err;
    } finally {
      activeRuns.delete(active);
      if (videoDir) await rm(videoDir, { recursive: true, force: true }).catch(() => {});
    }
  },
  { connection, concurrency: env.concurrency },
);

// Heartbeat (api/monitor.ts): the key drops if the worker crashes or can't reach Redis
let activeJobs = 0;
worker.on("active", () => {
  activeJobs += 1;
});
const jobDone = () => {
  activeJobs = Math.max(0, activeJobs - 1);
};
worker.on("completed", jobDone);
worker.on("failed", jobDone);
const heartbeatKey = `${WORKER_HEARTBEAT_PREFIX}${hostname()}:${process.pid}`;
const beat = () => {
  const hb: WorkerHeartbeat = {
    at: new Date().toISOString(),
    active: activeJobs,
    concurrency: env.concurrency,
  };
  connection
    .set(heartbeatKey, JSON.stringify(hb), "EX", WORKER_HEARTBEAT_TTL_SECONDS)
    .catch((err: unknown) => console.warn("[worker] couldn't write the heartbeat:", err));
};
const heartbeatTimer = setInterval(beat, 20_000);
heartbeatTimer.unref();
beat();

// Deploy or manual stop: running runs are finished, a second signal cuts the wait
const shutdown = createShutdown({
  closeWorker: () => worker.close(),
  activeRuns,
  drainMs: env.shutdownDrainMs,
  reportMs: env.shutdownReportMs,
  exit: (code) => process.exit(code),
});
process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());

worker.on("ready", () => console.log("Worker ready, waiting for jobs..."));
worker.on("failed", (job, err) => console.error(`Job failed: ${job?.id}`, err));
