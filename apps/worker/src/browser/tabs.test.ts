/**
 * Tabs and dialogs: real Chromium + a local server. Dialogs are answered right away, a new tab becomes
 * active, we return to the opener when it closes, the tab limit holds.
 */
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { chromium, type Browser, type Page } from "playwright";
import { BrowserTabs, describeBrowserEvents, MAX_TABS, TABS_LINE_RE } from "./tabs";

let server: Server;
let base: string;
let browser: Browser;

const PAGES: Record<string, string> = {
  "/": `<!doctype html><title>Shop</title>
    <p id="status">2 items</p>
    <button onclick="if (confirm('Empty the cart?')) document.getElementById('status').textContent = 'Cart is empty'">Empty cart</button>
    <button onclick="setTimeout(() => alert('Saved!'), 150)">Save later</button>
    <button onclick="document.getElementById('status').textContent = 'Hello ' + prompt('Your name?', 'Guest')">Name</button>
    <a href="/help" target="_blank">Help</a>
    <button onclick="window.open('/pay', 'pay', 'width=400,height=400')">Pay</button>`,
  "/help": `<!doctype html><title>Help</title><h1>Help center</h1>`,
  "/pay": `<!doctype html><title>Bank</title><h1>3D Secure</h1>
    <button onclick="window.opener.document.getElementById('status').textContent = 'Paid'; window.close()">Approve</button>`,
};

before(async () => {
  server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    res.writeHead(PAGES[path] ? 200 : 404, { "content-type": "text/html; charset=utf-8" });
    res.end(PAGES[path] ?? "not found");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  browser = await chromium.launch({ headless: true });
});

after(async () => {
  await browser.close();
  await new Promise<void>((r) => server.close(() => r()));
});

async function open() {
  const context = await browser.newContext();
  const first = await context.newPage();
  const activated: Page[] = [];
  const tabs = new BrowserTabs(context, first, (p) => activated.push(p));
  await first.goto(`${base}/`);
  return { context, first, tabs, activated, close: () => context.close() };
}

/** A short wait for events to arrive (dialog/tab events fire right after the action). */
const tick = (ms = 300) => new Promise((r) => setTimeout(r, ms));

describe("BrowserTabs", { timeout: 60_000 }, () => {
  it("confirm is accepted by default, dismissed if asked", async () => {
    const { first, tabs, close } = await open();
    try {
      tabs.answerDialogsWith("dismiss");
      await first.getByRole("button", { name: "Empty cart" }).click();
      await tick(100);
      assert.equal(await first.locator("#status").textContent(), "2 items");
      assert.deepEqual(tabs.drain(), [
        { kind: "dialog", dialogType: "confirm", message: "Empty the cart?", action: "dismissed" },
      ]);

      tabs.answerDialogsWith("accept");
      await first.getByRole("button", { name: "Empty cart" }).click();
      await tick(100);
      assert.equal(await first.locator("#status").textContent(), "Cart is empty");
      assert.deepEqual(tabs.drain(), [
        { kind: "dialog", dialogType: "confirm", message: "Empty the cart?", action: "accepted" },
      ]);
    } finally {
      await close();
    }
  });

  it("prompt is accepted with the default value, a delayed alert is caught too", async () => {
    const { first, tabs, close } = await open();
    try {
      await first.getByRole("button", { name: "Name" }).click();
      await tick(100);
      assert.equal(await first.locator("#status").textContent(), "Hello Guest");
      await first.getByRole("button", { name: "Save later" }).click();
      await tick();
      const events = tabs.drain();
      assert.deepEqual(
        events.map((e) => e.kind === "dialog" && e.dialogType),
        ["prompt", "alert"],
      );
      assert.match(describeBrowserEvents(events), /An alert dialog appeared: "Saved!"/);
    } finally {
      await close();
    }
  });

  it("target=_blank makes the new tab active, switch_tab goes back", async () => {
    const { first, tabs, activated, close } = await open();
    try {
      await first.getByRole("link", { name: "Help" }).click();
      await tick();
      await tabs.settle();
      assert.equal(tabs.count, 2);
      assert.notEqual(tabs.active, first);
      assert.equal(activated.at(-1), tabs.active);
      assert.equal(await tabs.active.title(), "Help");
      assert.deepEqual(tabs.drain(), [{ kind: "tab_opened", tab: 1, url: `${base}/help` }]);
      const line = tabs.tabsLine();
      assert.match(line, /^Tabs: \[0\] .*\/ {2}\[1, current\] .*\/help\n$/);
      assert.equal(`${line}URL: x\n`.replace(TABS_LINE_RE, ""), "URL: x\n");

      await tabs.switchTo(0);
      assert.equal(tabs.active, first);
      await assert.rejects(tabs.switchTo(7), /There is no tab 7/);
    } finally {
      await close();
    }
  });

  it("a new tab arriving late under load is awaited (the agent doesn't look at the old tab)", async () => {
    for (const [role, name] of [
      ["link", "Help"],
      ["button", "Pay"],
    ] as const) {
      const { first, tabs, close } = await open();
      try {
        await first.getByRole(role, { name }).click();
        // Simulates a loaded worker: right after the click Node is busy and Playwright's "new tab" event
        // can't be processed. The observation must still see the new tab.
        const busyUntil = Date.now() + 300;
        while (Date.now() < busyUntil) {
          // busy wait
        }
        await tabs.settle();
        assert.notEqual(tabs.active, first, `${name}: expected a new tab`);
        assert.equal(tabs.count, 2);
      } finally {
        await close();
      }
    }
  });

  it("no waiting at all on a step that opens no new window", async () => {
    const { first, tabs, close } = await open();
    try {
      await first.getByRole("button", { name: "Empty cart" }).click();
      const started = Date.now();
      await tabs.settle();
      assert.ok(Date.now() - started < 50, `${Date.now() - started} ms beklendi`);
    } finally {
      await close();
    }
  });

  it("after a payment window closes itself we return to the opener", async () => {
    const { first, tabs, close } = await open();
    try {
      await first.getByRole("button", { name: "Pay" }).click();
      await tick();
      await tabs.settle();
      assert.equal(await tabs.active.title(), "Bank");
      // The window closes inside the click; Playwright sometimes returns this as an error
      await tabs.active
        .getByRole("button", { name: "Approve" })
        .click()
        .catch((e: Error) => {
          if (!/closed/i.test(e.message)) throw e;
        });
      await tick();
      assert.equal(tabs.active, first);
      assert.equal(tabs.count, 1);
      assert.equal(await first.locator("#status").textContent(), "Paid");
      assert.deepEqual(tabs.drain(), [
        { kind: "tab_opened", tab: 1, url: `${base}/pay` },
        { kind: "tab_closed", url: `${base}/pay`, switchedTo: 0 },
      ]);
      // With a single tab left the view is as before (no tab line)
      assert.equal(tabs.tabsLine(), "");
    } finally {
      await close();
    }
  });

  it(`at most ${MAX_TABS} tabs stay open; the first tab isn't closed`, async () => {
    const { context, first, tabs, close } = await open();
    try {
      for (let i = 0; i < MAX_TABS + 2; i++) {
        await context.newPage();
      }
      await tick();
      assert.equal(tabs.count, MAX_TABS);
      assert.ok(!first.isClosed());
    } finally {
      await close();
    }
  });
});
