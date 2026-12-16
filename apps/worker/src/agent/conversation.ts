/**
 * The format of the conversation sent to the model: the loop (agent/loop.ts) builds messages with it, and
 * the training dataset (training/rebuild.ts) rebuilds the same messages from the trace with it.
 *
 * Both sides use the same functions so that if they drift the training data doesn't differ from what the
 * model actually saw; `training/rebuild.loop.test.ts` verifies they're identical with a real loop run.
 * Every change here must pass that test.
 */
import type Anthropic from "@anthropic-ai/sdk";
import type { BrowserEvent, DuplicateRequest, PageProblem } from "@detectline/shared";
import { describeDuplicateRequests } from "../browser/duplicate-requests";
import { describePageProblems } from "../browser/page-problems";
import { describeBrowserEvents } from "../browser/tabs";

/**
 * Removes terminal color codes (ANSI). Playwright only colors error messages in a terminal: the model
 * shouldn't see the same error differently depending on the environment (nor should training data and eval cassettes).
 */
export const stripAnsi = (text: string) => text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");

/** Tools that verify the result: if they fail the run can't pass; they don't change the page. */
export const isCheckTool = (name: string) => name === "assert_text" || name === "check_amount";

const PAGE_PREFIX = "Page:";
/** Page diff mode blocks (agent/page-diff.ts); removed too when a full page arrives. */
const PAGE_DIFF_PREFIXES = [
  "Page changes since your last view",
  "Page unchanged since your last view",
];
const isPageBlock = (text: string) =>
  text.startsWith(PAGE_PREFIX) || PAGE_DIFF_PREFIXES.some((p) => text.startsWith(p));
export const REMOVED_PAGE_TEXT = "Page: (earlier view removed)";
export const REMOVED_SCREENSHOT_TEXT = "(earlier screenshot removed)";

/** The text of the page view block. */
export function pageBlockText(view: string): string {
  return `${PAGE_PREFIX}\n${view}`;
}

/**
 * The notes coming before an observation's page view: browser events (dialogs, tabs) first, then page
 * problems (JS errors, 5xx), then double submissions. Empty ones aren't written.
 */
export function observationNotes(
  problems: PageProblem[],
  events: BrowserEvent[],
  duplicates: DuplicateRequest[] = [],
): string[] {
  return [
    describeBrowserEvents(events),
    describePageProblems(problems),
    describeDuplicateRequests(duplicates),
  ].filter(Boolean);
}

/**
 * Observation blocks: the notes followed by the page block. `pageText` is the block's text: the full page
 * (`pageBlockText(view)`) or, in diff mode, the diff text.
 */
export function observationBlocks(
  problems: PageProblem[],
  events: BrowserEvent[],
  pageText: string,
  /** Notes for a payment provider newly seen on the page (packs); the worker's own text. */
  providerNotes: string[] = [],
  /** Requests sent several times at once by a single action (browser/duplicate-requests.ts). */
  duplicates: DuplicateRequest[] = [],
): Anthropic.Messages.TextBlockParam[] {
  return [
    ...observationNotes(problems, events, duplicates).map((text) => ({
      type: "text" as const,
      text,
    })),
    ...providerNotes.map((text) => ({ type: "text" as const, text })),
    { type: "text" as const, text: pageText },
  ];
}

/**
 * Before a new page view is added to the conversation, replaces text blocks starting with `Page:` in
 * earlier messages with a short placeholder (W5).
 *
 * Each page view can be up to 15,000 characters, so keeping old views in the conversation multiplies the
 * input token cost every step; previous tool calls (`tool_use`) and results (`tool_result`) are enough for
 * the model to follow the history.
 */
export function stripOldPageSnapshots(messages: Anthropic.Messages.MessageParam[]): void {
  for (const msg of messages) {
    if (!Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (block.type === "text" && isPageBlock(block.text)) {
        block.text = REMOVED_PAGE_TEXT;
      }
    }
  }
  stripOldScreenshots(messages);
}

/**
 * look screenshots last only one turn: cost doesn't pile up and the 20 images per request limit (with a
 * stricter size limit above it) isn't approached.
 */
export function stripOldScreenshots(messages: Anthropic.Messages.MessageParam[]): void {
  for (const msg of messages) {
    if (!Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (block.type === "tool_result" && Array.isArray(block.content)) {
        block.content = block.content.map((part) =>
          part.type === "image" ? { type: "text" as const, text: REMOVED_SCREENSHOT_TEXT } : part,
        );
      }
    }
  }
}

/**
 * Adds an action's result and the following observation to the conversation. If the new block is a full
 * page, old views are removed first (the current behavior); if it's a diff, the last full page and earlier
 * diffs stay (the model builds the current state from them) and only old screenshots are removed.
 */
export function pushObservation(
  messages: Anthropic.Messages.MessageParam[],
  toolResult: Anthropic.Messages.ToolResultBlockParam,
  blocks: Anthropic.Messages.TextBlockParam[],
  pageKind: "full" | "diff",
): void {
  if (pageKind === "full") stripOldPageSnapshots(messages);
  else stripOldScreenshots(messages);
  messages.push({ role: "user", content: [toolResult, ...blocks] });
}

/**
 * Prompt cache in diff mode: the start of the conversation (the last full page and later diffs) doesn't
 * change across turns, so a moving marker goes on the last block; on the next request everything up to
 * that point is read from the cache. The marker in the first message's fixed context stays, the others
 * are removed (at most 4 markers per request: system, tools, fixed context, this).
 */
export function markMovingCacheBreakpoint(messages: Anthropic.Messages.MessageParam[]): void {
  messages.forEach((msg, i) => {
    if (!Array.isArray(msg.content)) return;
    msg.content.forEach((block, j) => {
      if (i === 0 && j === 0) return;
      if ("cache_control" in block) delete (block as { cache_control?: unknown }).cache_control;
    });
  });
  const last = messages.at(-1);
  if (last && Array.isArray(last.content) && last.content.length > 0) {
    const block = last.content.at(-1) as { cache_control?: { type: "ephemeral" } };
    block.cache_control = { type: "ephemeral" };
  }
}
