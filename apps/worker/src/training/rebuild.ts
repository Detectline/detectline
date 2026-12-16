/**
 * Rebuilds, from the training trace, the conversation the model actually saw at each decision.
 *
 * Why per turn: the loop removes old page views every turn. At turn k the model only saw the current page
 * in full. If the whole run were given as one conversation, turn k's page would be removed too and the
 * model would learn "I made this decision without seeing the page". So the context is built separately for
 * each decision: the messages up to that point, old pages removed, the last page full.
 *
 * Messages are built with the same functions the loop uses (agent/conversation.ts);
 * `rebuild.loop.test.ts` verifies they're identical to the messages sent to the model in a real loop run.
 *
 * The only known gap: the look screenshot is deliberately not written to the trace (text masking can't be
 * applied to images). The turn where the screenshot is still in context (right after the look) is marked
 * with `missingImage`; in later turns the screenshot was removed in the loop too, so the context is identical.
 */
import type Anthropic from "@anthropic-ai/sdk";
import type { RunTrainingTrace, TrainingTraceTurn } from "@detectline/shared";
import { observationBlocks, pageBlockText, pushObservation } from "../agent/conversation";

type MessageParam = Anthropic.Messages.MessageParam;

/** Turn kinds where the model made a decision (step_cache isn't the model's decision). */
const DECISION_KINDS = new Set<TrainingTraceTurn["kind"]>([
  "model_step",
  "finish",
  "finish_challenge",
  "skipped_duplicate_check",
  "terminal",
]);

export interface RebuiltTurn {
  /** Its index in `trace.turns`. */
  position: number;
  turn: TrainingTraceTurn;
  /** The messages sent to the model at this decision (excluding the decision itself). */
  messages: MessageParam[];
  /** The context had a screenshot not kept in the trace (an empty placeholder in its place). */
  missingImage: boolean;
}

/** The place of a screenshot not kept in the trace. Turned into text on the next turn, as in the loop. */
const MISSING_IMAGE: Anthropic.Messages.ImageBlockParam = {
  type: "image",
  source: { type: "base64", media_type: "image/png", data: "" },
};

/**
 * Reduces a model content block to the training data format: text, tool calls and thinking. Extra fields
 * the SDK adds (citations, caller...) and the thinking signature are dropped.
 */
export function normalizeAssistantBlock(
  block: Record<string, unknown>,
): Record<string, unknown> | null {
  switch (block.type) {
    case "text":
      return { type: "text", text: String(block.text ?? "") };
    case "tool_use":
      return {
        type: "tool_use",
        id: String(block.id ?? ""),
        name: String(block.name ?? ""),
        input: (block.input ?? {}) as Record<string, unknown>,
      };
    case "thinking":
      return { type: "thinking", thinking: String(block.thinking ?? "") };
    default:
      // Blocks with unreadable content like redacted_thinking are useless for training
      return null;
  }
}

/**
 * A model message in the context (history). Thinking blocks are dropped: the loop prunes old pages, so
 * earlier thinking signatures no longer hold and the API drops them (agent/model.ts, drop_block); the
 * model only sees text and tool calls in history.
 */
export function contextAssistantContent(
  blocks: Array<Record<string, unknown>> | undefined,
): Array<Record<string, unknown>> {
  return (blocks ?? [])
    .map(normalizeAssistantBlock)
    .filter((b): b is Record<string, unknown> => b !== null && b.type !== "thinking");
}

const hasImage = (messages: MessageParam[]) =>
  messages.some(
    (m) =>
      Array.isArray(m.content) &&
      m.content.some(
        (b) =>
          b.type === "tool_result" &&
          Array.isArray(b.content) &&
          b.content.some((part) => part.type === "image"),
      ),
  );

function toolUseIdOf(turn: TrainingTraceTurn): string {
  if (turn.decision?.toolUseId) return turn.decision.toolUseId;
  const block = turn.assistantContent?.find((b) => b.type === "tool_use");
  return String(block?.id ?? "");
}

/** Returns the model decisions in the trace, each with the context the model saw. */
export function rebuildConversation(trace: RunTrainingTrace): RebuiltTurn[] {
  const decisions = trace.turns
    .map((turn, position) => ({ turn, position }))
    .filter(({ turn }) => DECISION_KINDS.has(turn.kind));
  if (decisions.length === 0) return [];

  const messages: MessageParam[] = [
    {
      role: "user",
      content: [
        { type: "text", text: trace.initialStaticContext },
        // The first view is always a full page
        ...observationBlocks(
          trace.initialPageProblems ?? [],
          trace.initialBrowserEvents ?? [],
          pageBlockText(decisions[0]!.turn.pageSnapshot),
          [
            ...(trace.initialCaptchaNote ? [trace.initialCaptchaNote] : []),
            ...(trace.initialEmailWallNote ? [trace.initialEmailWallNote] : []),
            ...(trace.initialSmsWallNote ? [trace.initialSmsWallNote] : []),
            ...(trace.initialRateLimitNote ? [trace.initialRateLimitNote] : []),
          ],
          trace.initialDuplicateRequests ?? [],
        ),
      ],
    },
  ];

  const out: RebuiltTurn[] = [];
  for (let i = 0; i < decisions.length; i++) {
    const { turn, position } = decisions[i]!;
    out.push({
      position,
      turn,
      messages: structuredClone(messages),
      missingImage: hasImage(messages),
    });
    // The conversation ends after finish (accepted) and terminal turns
    if (turn.kind === "finish" || turn.kind === "terminal") break;
    const next = decisions[i + 1];
    if (!next) break;

    messages.push({
      role: "assistant",
      content: contextAssistantContent(
        turn.assistantContent,
      ) as unknown as Anthropic.Messages.ContentBlockParam[],
    });
    // As in the loop: the full page or (in diff mode) the diff text went to the next decision
    const text = turn.toolResult?.text ?? "";
    const diff = next.turn.pageDiff;
    pushObservation(
      messages,
      {
        type: "tool_result",
        tool_use_id: toolUseIdOf(turn),
        content: turn.screenshot ? [{ type: "text", text }, MISSING_IMAGE] : text,
        is_error: turn.toolResult?.isError ?? false,
      },
      observationBlocks(
        turn.pageProblems ?? [],
        turn.browserEvents ?? [],
        diff ?? pageBlockText(next.turn.pageSnapshot),
        [
          ...(turn.providerNotes ?? []),
          ...(turn.captchaNote ? [turn.captchaNote] : []),
          ...(turn.emailWallNote ? [turn.emailWallNote] : []),
          ...(turn.smsWallNote ? [turn.smsWallNote] : []),
          ...(turn.rateLimitNote ? [turn.rateLimitNote] : []),
          ...(turn.sessionNote ? [turn.sessionNote] : []),
          ...(turn.briefMessagesNote ? [turn.briefMessagesNote] : []),
          ...(turn.totpNote ? [turn.totpNote] : []),
        ],
        turn.duplicateRequests ?? [],
      ),
      diff !== undefined ? "diff" : "full",
    );
  }
  return out;
}
