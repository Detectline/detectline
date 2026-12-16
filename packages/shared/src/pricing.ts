/**
 * Model prices and the cost of a test.
 *
 * Prices in USD per million tokens (Anthropic pricing page, November 2026).
 * When prices change, only update this table; the cost of past tests stays recorded in
 * runs.cost_usd.
 *
 * Note: on Haiku 5.5 a single request above 100K tokens is billed at 5x. The worker only sends
 * total usage, so requests can't be told apart here; the worker trims the page view, so requests
 * stay far below that limit. If needed, the worker could add a separate field to Usage such as
 * "longPromptInputTokens".
 */
import type { Usage } from "./schemas";

export interface ModelPrice {
  input: number;
  output: number;
  cacheRead: number;
  /** 5-minute cache write price (the worker doesn't use the 1-hour cache). */
  cacheWrite: number;
}

export const MODEL_PRICES: Record<string, ModelPrice> = {
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  "claude-haiku-4-5": { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
};

/** Also recognizes dated names such as "claude-haiku-5-5-20261007". */
export function priceFor(model: string): ModelPrice | null {
  if (MODEL_PRICES[model]) return MODEL_PRICES[model];
  const base = Object.keys(MODEL_PRICES).find((k) => model.startsWith(`${k}-`));
  return base ? MODEL_PRICES[base]! : null;
}

/** Dollar cost of the usage, rounded to 6 decimals. null for unknown models. */
export function costUsd(usage: Usage): number | null {
  const p = priceFor(usage.model);
  if (!p) return null;
  const total =
    (usage.inputTokens * p.input +
      usage.outputTokens * p.output +
      usage.cacheReadTokens * p.cacheRead +
      usage.cacheWriteTokens * p.cacheWrite) /
    1_000_000;
  return Math.round(total * 1e6) / 1e6;
}
