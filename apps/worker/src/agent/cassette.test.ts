/**
 * Cassette matching and color codes: Playwright only colors error messages in a terminal. A cassette
 * recorded in a terminal (with color codes) must match in an environment without them (CI) too.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type Anthropic from "@anthropic-ai/sdk";
import {
  ORIGIN_PLACEHOLDER,
  recordingDecide,
  replayingDecide,
  type CassetteEntry,
} from "./cassette";
import { stripAnsi } from "./conversation";

type DecideFn = Parameters<typeof recordingDecide>[0];
const ORIGIN = "http://127.0.0.1:5173";

const reply = (n: number) => ({ id: `msg_${n}`, content: [], usage: {} }) as unknown;
const messages = (error: string): Anthropic.Messages.MessageParam[] => [
  { role: "user", content: [{ type: "text", text: `Page: ${ORIGIN}/cart` }] },
  {
    role: "user",
    content: [
      { type: "tool_result", tool_use_id: "t1", content: `Error: ${error}`, is_error: true },
    ],
  },
];

async function record(errors: string[]): Promise<CassetteEntry[]> {
  const entries: CassetteEntry[] = [];
  let n = 0;
  const inner = (async () => reply(n++)) as unknown as DecideFn;
  const decide = recordingDecide(inner, {
    scenario: "s#1",
    origin: ORIGIN,
    sink: (e) => entries.push(e),
  });
  for (const e of errors) await decide("system", messages(e), [], "haiku");
  return entries;
}

describe("cassettes and color codes", () => {
  it("stripAnsi removes color codes and doesn't touch the text", () => {
    assert.equal(
      stripAnsi("\x1b[2m  - waiting for getByRole('link')\x1b[22m done"),
      "  - waiting for getByRole('link') done",
    );
    assert.equal(stripAnsi("plain [2m text"), "plain [2m text");
  });

  it("a request recorded with color codes matches when replayed without them; the entry is used once", async () => {
    const colored = "\x1b[2m  - waiting for link\x1b[22m";
    const entries = await record([colored, "second"]);
    // An old cassette: recorded without removing color codes (the hash and stored messages have them)
    const old = entries[0]!;
    old.key = "hash-of-the-colored-request";
    old.request!.messages = JSON.parse(
      JSON.stringify(messages(colored)).split(ORIGIN).join(ORIGIN_PLACEHOLDER),
    );
    const decide = replayingDecide(entries, { scenario: "s#1", origin: ORIGIN });
    assert.deepEqual(await decide("system", messages(stripAnsi(colored)), [], "haiku"), reply(0));
    assert.deepEqual(await decide("system", messages("second"), [], "haiku"), reply(1));
    // If the same request comes again there's no entry: divergence
    await assert.rejects(
      decide("system", messages(stripAnsi(colored)), [], "haiku"),
      /Replay diverged in s#1 at model call 2/,
    );
  });

  it("a real difference still counts as divergence", async () => {
    const entries = await record(["Timeout waiting for Checkout"]);
    const decide = replayingDecide(entries, { scenario: "s#1", origin: ORIGIN });
    await assert.rejects(
      decide("system", messages("Timeout waiting for Pay"), [], "haiku"),
      /the request differs from the recording/,
    );
  });
});
