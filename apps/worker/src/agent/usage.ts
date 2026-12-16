/**
 * Sums the token usage of Anthropic model calls made during the run (W2).
 *
 * The worker only accumulates raw token counts; the USD cost is computed on the api side using the model
 * price table.
 *
 * The `UsageMeter` instance is created outside at the start of `index.ts` (or `runFlow`), so tokens spent so
 * far aren't lost even if the run is cut short by an unexpected error (`error`) and can be reported to the
 * api in the `catch` block.
 */
import type Anthropic from "@anthropic-ai/sdk";
import { costUsd, type Usage } from "@detectline/shared";
import { env } from "../env";

export class UsageMeter {
  readonly model: string;
  modelCalls = 0;
  inputTokens = 0;
  outputTokens = 0;
  cacheReadTokens = 0;
  cacheWriteTokens = 0;

  constructor(model: string = env.model) {
    this.model = model;
  }

  /** Adds the `usage` field of a single `messages.create` response to the total. */
  add(usage: Anthropic.Messages.Usage): void {
    this.modelCalls += 1;
    this.inputTokens += usage.input_tokens ?? 0;
    this.outputTokens += usage.output_tokens ?? 0;
    this.cacheReadTokens += usage.cache_read_input_tokens ?? 0;
    this.cacheWriteTokens += usage.cache_creation_input_tokens ?? 0;
  }

  /** The model cost so far (USD); 0 for a model with an unknown price. */
  costUsd(): number {
    return costUsd(this.snapshot()) ?? 0;
  }

  /** Returns the current usage summary matching the `RunResult.usage` schema. */
  snapshot(): Usage {
    return {
      model: this.model,
      modelCalls: this.modelCalls,
      inputTokens: this.inputTokens,
      outputTokens: this.outputTokens,
      cacheReadTokens: this.cacheReadTokens,
      cacheWriteTokens: this.cacheWriteTokens,
    };
  }
}
