/**
 * The model layer. The rest of the agent only knows the decide() function.
 * Another provider or our own fine-tuned model can plug in here later without changing anything in the
 * agent code.
 */
import Anthropic from "@anthropic-ai/sdk";
import { env } from "../env";
import { ModelCapacityError, modelGate, WaitBudget } from "./model-gate";

// A single model call takes at most 60 s. createMessage does the retrying, not the SDK: 429s must go
// through the gate shared by all runs (model-gate.ts), while the SDK retries each call on its own.
// The client is created on the first call, so CLI argument checks and unit tests can import the module
// without ANTHROPIC_API_KEY set.
// One client per key: each team's tests run on that team's own Anthropic key (the worker gets it
// from the api when the test starts); tools without a team key use ANTHROPIC_API_KEY.
const clients = new Map<string, Anthropic>();
function getClient(apiKey?: string): Anthropic {
  const key = apiKey || env.anthropicKey;
  let client = clients.get(key);
  if (!client) {
    client = new Anthropic({ apiKey: key, timeout: 60_000, maxRetries: 0 });
    clients.set(key, client);
  }
  return client;
}

/** 529 overloaded, 5xx, dropped connections: retried at most this many times at increasing intervals. */
const MAX_TRANSIENT_RETRIES = 5;
/** How long a call without a budget (e.g. eval recording) may wait on the rate limit. */
const DEFAULT_WAIT_MS = 5 * 60_000;

/** `retry-after-ms` / `retry-after` (seconds or a date); undefined if absent. */
export function retryAfterMs(headers: Headers | undefined): number | undefined {
  const ms = Number.parseFloat(headers?.get("retry-after-ms") ?? "");
  if (ms >= 0) return ms;
  const raw = headers?.get("retry-after");
  if (!raw) return undefined;
  const parsed = Number.isNaN(Number(raw)) ? Date.parse(raw) - Date.now() : Number(raw) * 1000;
  return Number.isNaN(parsed) ? undefined : Math.max(0, parsed);
}

function isTransient(err: unknown): boolean {
  if (err instanceof Anthropic.APIConnectionError) return true;
  if (!(err instanceof Anthropic.APIError) || !err.status) return false;
  const told = err.headers?.get("x-should-retry");
  if (told === "true") return true;
  if (told === "false") return false;
  return err.status === 408 || err.status === 409 || err.status >= 500;
}

/** A wait growing from 0.5 s to 8 s; the server's time if it gave one under 60 s. */
function transientDelayMs(err: unknown, attempt: number): number {
  const told = err instanceof Anthropic.APIError ? retryAfterMs(err.headers) : undefined;
  if (told !== undefined && told < 60_000) return told;
  return Math.min(500 * 2 ** attempt, 8_000) * (1 - Math.random() * 0.25);
}

/**
 * Sends a request to the model. On the rate limit it waits at the shared gate (at most `budget`, then
 * ModelCapacityError); retries 5 times on other temporary errors.
 */
async function createMessage(
  body: Anthropic.Messages.MessageCreateParamsNonStreaming,
  options: Anthropic.RequestOptions | undefined,
  budget: WaitBudget,
  apiKey?: string,
): Promise<Anthropic.Messages.Message> {
  const gate = modelGate(body.model);
  let transientRetries = 0;
  for (;;) {
    const queuedAt = Date.now();
    const permit = await gate
      .acquire(budget.remainingMs)
      .finally(() => budget.add(Date.now() - queuedAt));
    try {
      const { data, response } = await getClient(apiKey)
        .messages.create(body, options)
        .withResponse();
      permit.succeeded(response.headers, {
        input: data.usage.input_tokens + (data.usage.cache_creation_input_tokens ?? 0),
        output: data.usage.output_tokens,
      });
      return data;
    } catch (err) {
      if (err instanceof Anthropic.RateLimitError) {
        permit.rateLimited(retryAfterMs(err.headers));
        if (err.headers?.get("x-should-retry") === "false") {
          throw new ModelCapacityError({ cause: err });
        }
        continue;
      }
      permit.failed();
      if (!isTransient(err) || transientRetries >= MAX_TRANSIENT_RETRIES) throw err;
      await new Promise((r) => setTimeout(r, transientDelayMs(err, transientRetries)));
      transientRetries += 1;
    }
  }
}

/**
 * Asks the model for the next step: the system prompt + conversation history + tool list go out, the
 * model's answer (the tool it wants to call) comes back. Parallel tool calls are off: the model calls a
 * single tool per turn.
 */
export async function decide(
  system: string,
  messages: Anthropic.Messages.MessageParam[],
  tools: Anthropic.Messages.Tool[],
  /** Anthropic model id (the run's selected model; ANTHROPIC_MODEL if not given) */
  model: string = env.model,
  budget: WaitBudget = new WaitBudget(Date.now(), DEFAULT_WAIT_MS),
  /** The team's Anthropic key (verilmezse ANTHROPIC_API_KEY) */
  apiKey?: string,
) {
  // The system prompt and tool definitions stay the same every step, so they're marked with the
  // ephemeral prompt cache (W5). Tokens read from the cache cut the cost substantially.
  const cachedTools: Anthropic.Messages.Tool[] = tools.map((tool, index) =>
    index === tools.length - 1 ? { ...tool, cache_control: { type: "ephemeral" } } : tool,
  );

  // Haiku is forced to call a tool. Sonnet / Opus 5.5 don't support forcing (400) and always answer
  // with thinking: called with "auto", max_tokens is kept wide for the thinking budget and effort "low"
  // is chosen for cost. The loop prunes old page views, so earlier thinking signatures no longer hold;
  // the API is asked to drop those blocks (drop_block).
  const forced = forcesToolUse(model);
  return createMessage(
    {
      model,
      max_tokens: forced ? 1024 : 4096,
      ...(forced
        ? {}
        : ({
            output_config: { effort: "low" },
            thinking: {
              type: "adaptive",
              block_binding: { prefix_mismatch_behavior: "drop_block" },
            },
          } as object)),
      system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }],
      messages,
      tools: cachedTools,
      // It must call exactly one tool every step. With parallel calls on the model could return several
      // tool_uses; the loop runs one tool per step, so the unanswered call would cause a 400 on the next request.
      tool_choice: { type: forced ? "any" : "auto", disable_parallel_tool_use: true },
    },
    forced ? undefined : { headers: { "anthropic-beta": "thinking-binding-controls-2026-08-01" } },
    budget,
    apiKey,
  );
}

/** Models that can be forced to call a tool (Haiku). */
export const forcesToolUse = (model: string) => model.startsWith("claude-haiku");
