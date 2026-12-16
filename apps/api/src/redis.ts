/**
 * General-purpose Redis connection (short keys: webhook dedup, pending triggers).
 * The queue (queue.ts) and the rate limiter use their own connections.
 */
import { Redis } from "ioredis";
import { env } from "./env";

export const redis = new Redis(env.redisUrl, { maxRetriesPerRequest: 2 });
