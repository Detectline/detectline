/**
 * Recording and replaying model calls (cassettes). Running the eval once in record mode with the real
 * model is enough; afterwards anyone can replay it for free without an API key.
 *
 * During replay each request is compared with the recorded one (by hash): if they match the recorded
 * response is returned; otherwise ReplayMismatchError says in which scenario, which turn and which line of
 * the message sent to the model they diverged. So every PR shows for free whether a worker change altered
 * the messages sent to the model (and therefore the agent's behavior).
 *
 * Matching ignores things that change on every run or don't affect what the model sees: the test site's
 * address (port), UUIDs (e.g. order numbers), screenshot bytes and prompt cache markers. The old address in
 * a recorded response is replaced with the new one during replay.
 *
 * Limit: if behavior changed on purpose (prompt, tool, page view) the cassette must be re-recorded; it
 * doesn't replace a real eval, it answers "did this change break something".
 */
import { createHash } from "node:crypto";
import type Anthropic from "@anthropic-ai/sdk";
import { stripAnsi } from "./conversation";
import type { decide } from "./model";

type DecideFn = typeof decide;
type ModelResponse = Awaited<ReturnType<DecideFn>>;

export const ORIGIN_PLACEHOLDER = "{{SITE}}";
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

export interface CassetteEntry {
  /** The run the entry belongs to (e.g. "coupon-bug#1"). */
  scenario: string;
  /** The order of the model call within the run. */
  turn: number;
  /** The request's hash (normalized). */
  key: string;
  /** The normalized text of the last message sent to the model: to show the difference on divergence. */
  view: string;
  /**
   * Enough of the request to explain a divergence: hashes of the model, system prompt and tool
   * definitions, and the normalized messages. May be absent in old cassettes.
   */
  request?: RequestShape;
  /** The model's response (site address as a placeholder). */
  response: unknown;
}

interface RequestShape {
  model: string;
  systemSha: string;
  toolsSha: string;
  messages: unknown;
}

const sha = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);

export class ReplayMismatchError extends Error {
  override name = "ReplayMismatchError";
}

/** Pins values that change on every run: site address, UUIDs, image bytes. */
function normalizeText(text: string, origin: string): string {
  // Color codes are ignored: cassettes recorded in a terminal should match in CI too
  return stripAnsi(text).split(origin).join(ORIGIN_PLACEHOLDER).replace(UUID_RE, "{{UUID}}");
}

function normalizeValue(value: unknown, origin: string): unknown {
  if (typeof value === "string") return normalizeText(value, origin);
  if (Array.isArray(value)) return value.map((v) => normalizeValue(v, origin));
  if (!value || typeof value !== "object") return value;
  const obj = value as Record<string, unknown>;
  // Screenshot: its bytes vary by machine (fonts, scale); only its presence matters
  if (obj.type === "base64" && typeof obj.data === "string") {
    return { ...obj, data: "{{IMAGE}}" };
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    // The prompt cache marker affects billing, not what the model sees
    if (k === "cache_control") continue;
    out[k] = normalizeValue(v, origin);
  }
  return out;
}

/** The text of the last user message (page view, tool result): to show the difference. */
function lastUserText(messages: Anthropic.Messages.MessageParam[]): string {
  const last = messages.at(-1);
  if (!last) return "";
  if (typeof last.content === "string") return last.content;
  return last.content
    .map((b) => {
      if (b.type === "text") return b.text;
      if (b.type === "tool_result") {
        return typeof b.content === "string"
          ? b.content
          : (b.content ?? []).map((p) => (p.type === "text" ? p.text : `[${p.type}]`)).join("\n");
      }
      return `[${b.type}]`;
    })
    .join("\n");
}

function requestKey(
  args: Parameters<DecideFn>,
  origin: string,
): { key: string; view: string; request: RequestShape } {
  const [system, messages, tools, model] = args;
  const normalized = normalizeValue({ system, messages, tools, model: model ?? "" }, origin) as {
    system: unknown;
    messages: unknown;
    tools: unknown;
    model: string;
  };
  return {
    key: createHash("sha256").update(JSON.stringify(normalized)).digest("hex"),
    view: normalizeText(lastUserText(messages), origin),
    request: {
      model: normalized.model,
      systemSha: sha(normalized.system),
      toolsSha: sha(normalized.tools),
      messages: normalized.messages,
    },
  };
}

/** Removes color codes from every string in the value (for messages of old recordings). */
function stripAnsiDeep(value: unknown): unknown {
  if (typeof value === "string") return stripAnsi(value);
  if (Array.isArray(value)) return value.map(stripAnsiDeep);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, stripAnsiDeep(v)]));
  }
  return value;
}

/**
 * A second matching key: from the request hash stored in the recording (model, system and tool hashes,
 * messages), with color codes removed. So old recordings made with color codes (in a terminal) still
 * match even though color codes no longer go to the model.
 */
function shapeKey(r: RequestShape): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        model: r.model,
        systemSha: r.systemSha,
        toolsSha: r.toolsSha,
        messages: stripAnsiDeep(r.messages),
      }),
    )
    .digest("hex");
}

/** Where the recorded and current requests diverged (a readable explanation, English). */
function explainDifference(
  recorded: CassetteEntry,
  now: { view: string; request: RequestShape },
): string {
  if (recorded.view !== now.view) return firstDifference(recorded.view, now.view);
  const before = recorded.request;
  if (!before) return firstDifference(recorded.view, now.view);
  if (before.model !== now.request.model) {
    return `the model differs: recorded ${before.model}, now ${now.request.model}`;
  }
  if (before.systemSha !== now.request.systemSha) return "the system prompt differs";
  if (before.toolsSha !== now.request.toolsSha) return "the tool definitions differ";
  return `an earlier message differs, ${firstDifference(
    JSON.stringify(before.messages, null, 1),
    JSON.stringify(now.request.messages, null, 1),
  )}`;
}

/** The first differing line of two texts (with its line number). */
export function firstDifference(recorded: string, current: string): string {
  const a = recorded.split("\n");
  const b = current.split("\n");
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (a[i] !== b[i]) {
      return `line ${i + 1}:\n  recorded: ${JSON.stringify(a[i] ?? "(none)")}\n  now:      ${JSON.stringify(b[i] ?? "(none)")}`;
    }
  }
  return "the texts are the same";
}

/** Wraps the real model call: writes every call (request hash + response) to `sink`. */
export function recordingDecide(
  inner: DecideFn,
  opts: { scenario: string; origin: string; sink: (entry: CassetteEntry) => void },
): DecideFn {
  let turn = 0;
  return (async (...args: Parameters<DecideFn>) => {
    const { key, view, request } = requestKey(args, opts.origin);
    const response = await inner(...args);
    opts.sink({
      scenario: opts.scenario,
      turn: turn++,
      key,
      view,
      request,
      response: JSON.parse(JSON.stringify(response).split(opts.origin).join(ORIGIN_PLACEHOLDER)),
    });
    return response;
  }) as DecideFn;
}

/**
 * Replays from the recording: the model is never called. If the same request was recorded several times
 * (repeats of the same scenario) responses are given in recording order.
 */
export function replayingDecide(
  entries: CassetteEntry[],
  opts: { scenario: string; origin: string },
): DecideFn {
  const own = entries.filter((e) => e.scenario === opts.scenario);
  const byKey = new Map<string, CassetteEntry[]>();
  const byShape = new Map<string, CassetteEntry[]>();
  for (const e of own) {
    byKey.set(e.key, [...(byKey.get(e.key) ?? []), e]);
    if (e.request) {
      const k = shapeKey(e.request);
      byShape.set(k, [...(byShape.get(k) ?? []), e]);
    }
  }
  // An entry is used once with either of the two keys
  const used = new Set<CassetteEntry>();
  const take = (list: CassetteEntry[] | undefined) => {
    while (list?.length) {
      const e = list.shift()!;
      if (!used.has(e)) {
        used.add(e);
        return e;
      }
    }
    return undefined;
  };
  let turn = 0;
  return (async (...args: Parameters<DecideFn>) => {
    const now = requestKey(args, opts.origin);
    const match = take(byKey.get(now.key)) ?? take(byShape.get(shapeKey(now.request)));
    const current = turn++;
    if (!match) {
      const recorded = own.find((e) => e.turn === current);
      throw new ReplayMismatchError(
        recorded
          ? `Replay diverged in ${opts.scenario} at model call ${current}: the request differs from the recording, ${explainDifference(recorded, now)}`
          : `Replay diverged in ${opts.scenario} at model call ${current}: the recording has no call ${current} (${own.length} recorded).`,
      );
    }
    return JSON.parse(
      JSON.stringify(match.response).split(ORIGIN_PLACEHOLDER).join(opts.origin),
    ) as ModelResponse;
  }) as DecideFn;
}

/** Lines of a JSONL cassette file (empty lines skipped). */
export function parseCassette(raw: string): CassetteEntry[] {
  return raw
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as CassetteEntry);
}
