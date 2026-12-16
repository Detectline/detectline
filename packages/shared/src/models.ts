/**
 * The models a project can use.
 *
 * Haiku is the default. Sonnet and Opus are more careful on long flows but cost roughly 20 and 40
 * times more per step on the team's Anthropic key:
 *   model    average model cost per step (from real tests)
 *   haiku    ~$0.0004
 *   sonnet   ~$0.008
 *   opus     ~$0.016
 *
 * The default cost estimate scales with PRICE_MULTIPLIER. Every test also has a hard model budget
 * (MAX_RUN_COST_USD in the api): the worker stops the test before its model spend goes over.
 */
import { z } from "zod";

export const ModelTier = z.enum(["haiku", "sonnet", "opus"]);
export type ModelTier = z.infer<typeof ModelTier>;

export const MODEL_TIERS = ModelTier.options;

/** Anthropic model ids */
export const MODEL_ID: Record<ModelTier, string> = {
  haiku: "claude-haiku-5-5",
  sonnet: "claude-sonnet-5-5",
  opus: "claude-opus-5-5",
};

export const MODEL_LABEL: Record<ModelTier, string> = {
  haiku: "Claude Haiku 5.5",
  sonnet: "Claude Sonnet 5.5",
  opus: "Claude Opus 5.5",
};

/** Rough price ratio to Haiku (used to scale the default cost estimate). */
export const PRICE_MULTIPLIER: Record<ModelTier, number> = {
  haiku: 1,
  sonnet: 3,
  opus: 6,
};
