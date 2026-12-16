/**
 * Device profiles and mobile sessions: real Chromium + a local server.
 */
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { devices } from "playwright";
import { RunJob } from "@detectline/shared";

process.env.ALLOW_PRIVATE_TARGETS = "true";
const { DEVICE_PROFILES, deviceContextBlock, deviceProfile } = await import("./devices");
const { openSession, snapshot } = await import("./session");

let server: Server;
let base: string;

before(async () => {
  server = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    const wide = req.url === "/wide";
    // A responsive page: on a narrow screen the menu hides behind a button
    res.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1">
      <style>@media (max-width:600px){nav{display:none}} @media (min-width:601px){#menu{display:none}}</style>
      </head><body><nav><a href="/cart">Cart</a></nav><button id="menu">Menu</button>
      ${wide ? '<div style="width:700px">Promo</div>' : "<p>Shop</p>"}</body></html>`);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => new Promise<void>((r) => server.close(() => r())));

describe("device profiles", () => {
  it("mobile sizes come from Playwright's verified list, not by hand", () => {
    for (const [id, name] of [
      ["galaxy_s24", "Galaxy S24"],
      ["pixel_10_pro", "Pixel 10 Pro"],
      ["iphone_17_pro", "iPhone 17 Pro"],
    ] as const) {
      const p = DEVICE_PROFILES[id];
      const d = devices[name]!;
      assert.equal(p.mobile, true);
      assert.equal(p.browser, d.defaultBrowserType);
      assert.deepEqual(p.context, {
        viewport: d.viewport,
        userAgent: d.userAgent,
        deviceScaleFactor: d.deviceScaleFactor,
        isMobile: true,
        hasTouch: true,
      });
    }
    assert.deepEqual(DEVICE_PROFILES.galaxy_s24.viewport, { width: 360, height: 780 });
  });

  it("the default desktop is 1280x800 and no note is added to the prompt (existing runs don't change)", () => {
    assert.equal(deviceProfile(undefined).id, "desktop");
    assert.deepEqual(DEVICE_PROFILES.desktop.context, { viewport: { width: 1280, height: 800 } });
    assert.equal(deviceContextBlock(DEVICE_PROFILES.desktop), "");
    assert.match(
      deviceContextBlock(DEVICE_PROFILES.galaxy_s24),
      /^Device: Samsung Galaxy S24 mobile phone, 360x780 touch screen\./,
    );
  });

  it("RunJob: the device field is optional; an unknown value doesn't drop the job, it falls back to desktop", () => {
    const job = {
      runId: "00000000-0000-4000-8000-000000000000",
      baseUrl: "https://pr-1.example.app",
      flow: { name: "f", instructions: "i" },
    };
    assert.equal(RunJob.parse(job).device, undefined);
    assert.equal(RunJob.parse({ ...job, device: "pixel_10_pro" }).device, "pixel_10_pro");
    const unknown = RunJob.safeParse({ ...job, device: "iphone_99" });
    assert.ok(unknown.success);
    assert.equal(unknown.data.device, undefined);
  });
});

describe("mobile session", { timeout: 60_000 }, () => {
  it("looks like a phone: narrow screen, touch, Android browser; the site switches to its mobile layout", async () => {
    const session = await openSession(true, { device: DEVICE_PROFILES.galaxy_s24 });
    try {
      await session.page.goto(`${base}/`);
      const [width, coarse, ua] = (await session.page.evaluate(
        "[innerWidth, matchMedia('(pointer: coarse)').matches, navigator.userAgent]",
      )) as [number, boolean, string];
      assert.equal(width, 360);
      assert.equal(coarse, true);
      assert.match(ua, /Android/);
      // The responsive page hides the menu behind a button on a phone
      assert.equal(await session.page.getByRole("button", { name: "Menu" }).isVisible(), true);
      assert.equal(await session.page.getByRole("link", { name: "Cart" }).isVisible(), false);
    } finally {
      await session.close();
    }
  });

  it("a Layout line is added to the view if the page overflows the phone screen; not if it doesn't, nor on desktop", async () => {
    const phone = await openSession(true, { device: DEVICE_PROFILES.galaxy_s24 });
    const desktop = await openSession(true);
    try {
      await phone.page.goto(`${base}/wide`);
      const wide = await snapshot(phone.page, null, { checkOverflow: true });
      assert.match(
        wide,
        /\nLayout: the page is \d+px wide but the screen is 360px; users must scroll sideways\.\n/,
      );

      await phone.page.goto(`${base}/`);
      assert.ok(!(await snapshot(phone.page, null, { checkOverflow: true })).includes("Layout:"));

      await desktop.page.goto(`${base}/wide`);
      assert.ok(
        !(await snapshot(desktop.page, null, { checkOverflow: false })).includes("Layout:"),
      );
    } finally {
      await phone.close();
      await desktop.close();
    }
  });

  it("iPhone opens in WebKit: Safari identity, touch screen, WebRTC off", async () => {
    const phone = await openSession(true, { device: DEVICE_PROFILES.iphone_17_pro });
    try {
      assert.equal(phone.page.context().browser()?.browserType().name(), "webkit");
      await phone.page.goto(`${base}/`);
      const info = (await phone.page.evaluate(
        "({ ua: navigator.userAgent, touch: 'ontouchstart' in window, rtc: typeof window.RTCPeerConnection, w: innerWidth })",
      )) as { ua: string; touch: boolean; rtc: string; w: number };
      assert.match(info.ua, /iPhone.*Safari/);
      assert.equal(info.touch, true);
      assert.equal(info.rtc, "undefined");
      assert.equal(info.w, 402);
      assert.equal(await phone.page.getByRole("button", { name: "Menu" }).isVisible(), true);
      assert.match(
        deviceContextBlock(DEVICE_PROFILES.iphone_17_pro),
        /^Device: Apple iPhone 17 Pro mobile phone, 402x681 touch screen, Safari browser\./,
      );
    } finally {
      await phone.close();
    }
  });
});
