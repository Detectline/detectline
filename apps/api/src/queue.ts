/**
 * BullMQ producer. Runs are added to the `runs` queue and consumed by the worker.
 */
import { Queue } from "bullmq";
import { Redis } from "ioredis";
import { QUEUE_NAME, type RunJob } from "@detectline/shared";
import { env } from "./env";

const connection = new Redis(env.redisUrl, { maxRetriesPerRequest: null });

export const runQueue = new Queue<RunJob>(QUEUE_NAME, {
  connection,
  defaultJobOptions: {
    // A failed run isn't retried automatically: every attempt costs model usage
    attempts: 1,
    // Redis keeps only the latest finished jobs (results are in Postgres anyway)
    removeOnComplete: 1000,
    removeOnFail: 1000,
  },
});

/** Closes the queue and the Redis connection (tests; so the process doesn't hang on an open connection). */
export async function closeQueue(): Promise<void> {
  await runQueue.close();
  connection.disconnect();
}
