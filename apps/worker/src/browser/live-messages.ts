/**
 * Briefly shown messages: text written to alert / status / aria-live regions that disappears before the
 * observation, like a toast, "Saved" or "Wrong password".
 *
 * Problem: the observation takes the page's final state after the action. If a message shown for a second
 * or two is gone by then the model never sees it; "was it saved" or "did it error" goes unanswered.
 *
 * Solution: in every document a MutationObserver reports live region text to the worker the moment it
 * changes (exposeBinding). In the observation, texts still present in the latest view are dropped (the
 * model sees them already); the rest go out with a "Messages shown briefly" note and are written to the
 * training trace (agent/observation.ts).
 *
 * The text comes from the site: masked and shown as quoted data. A malicious site can call the binding
 * directly; the buffer and the messages per observation are capped.
 */
import type { BrowserContext } from "playwright";

const BINDING = "__detectlineLiveMessage";
/** At most this many messages go to the model per observation. */
export const MAX_BRIEF_MESSAGES = 5;
/** Maximum characters per message. */
export const MAX_MESSAGE_CHARS = 200;
// The most messages piled up between observations (the rest are dropped)
const MAX_BUFFER = 50;

// Runs in the browser. Live regions: alert, status, log and aria-live (except off)
const INIT_SCRIPT = `(() => {
  const send = window[${JSON.stringify(BINDING)}];
  if (typeof send !== "function") return;
  delete window[${JSON.stringify(BINDING)}];
  const SELECTOR = '[role="alert"], [role="alertdialog"], [role="status"], [role="log"], [aria-live]:not([aria-live="off"])';
  const last = new WeakMap();
  const report = (region) => {
    const text = String(region.innerText || region.textContent || "").replace(/\\s+/g, " ").trim().slice(0, ${MAX_MESSAGE_CHARS});
    // Forgotten when the region empties: the same notification ("Saved") is reported again if it reappears on the next action
    if (!text) { last.delete(region); return; }
    if (last.get(region) === text) return;
    last.set(region, text);
    try { send(text); } catch (e) {}
  };
  const regionOf = (node) => {
    const el = node && (node.nodeType === 1 ? node : node.parentElement);
    return el && el.closest ? el.closest(SELECTOR) : null;
  };
  const scan = (node) => {
    if (!node || node.nodeType !== 1) return;
    if (node.matches(SELECTOR)) report(node);
    for (const r of node.querySelectorAll(SELECTOR)) report(r);
  };
  const start = () => {
    new MutationObserver((records) => {
      for (const rec of records) {
        const region = regionOf(rec.target);
        if (region) report(region);
        for (const n of rec.addedNodes) scan(n);
      }
    }).observe(document.documentElement, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["role", "aria-live", "hidden", "class", "style"] });
    scan(document.documentElement);
  };
  if (document.documentElement) start();
  else document.addEventListener("DOMContentLoaded", start, { once: true });
})();`;

export interface LiveMessageWatcher {
  /** Text written to live regions since the last call (in arrival order, without duplicates). */
  drain(): string[];
}

/** Starts listening to live regions in every tab and document of the context. */
export async function watchLiveMessages(context: BrowserContext): Promise<LiveMessageWatcher> {
  let buffer: string[] = [];
  await context.exposeBinding(BINDING, (_source, text: unknown) => {
    if (typeof text !== "string" || buffer.length >= MAX_BUFFER) return;
    const t = text.slice(0, MAX_MESSAGE_CHARS);
    if (t && !buffer.includes(t)) buffer.push(t);
  });
  await context.addInitScript({ content: INIT_SCRIPT });
  return {
    drain() {
      const out = buffer;
      buffer = [];
      return out;
    },
  };
}

const norm = (s: string) => s.replace(/\\(.)/g, "$1").replace(/\s+/g, " ").trim().toLowerCase();

/**
 * Messages no longer visible at observation time: ones whose text appears in the latest page view are
 * dropped, at most MAX_BRIEF_MESSAGES remain.
 */
export function briefMessages(messages: string[], pageView: string): string[] {
  const view = norm(pageView);
  return messages.filter((m) => !view.includes(norm(m))).slice(0, MAX_BRIEF_MESSAGES);
}

/** The note sent to the model (English). The messages come from the site: quoted, as data. */
export function briefMessagesNote(messages: string[]): string {
  return (
    "Messages shown briefly (text the site showed in an alert or status area during the last " +
    "action; it was gone before this page view):\n" +
    messages.map((m) => `- ${JSON.stringify(m)}`).join("\n")
  );
}
