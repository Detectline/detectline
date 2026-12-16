/**
 * No emails to real people: reserved domains and test accounts are allowed, real-looking addresses are
 * never typed in fill (also tried with real Chromium + a local server).
 */
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { chromium, type Browser } from "playwright";
import { deliverableEmail, deliverableEmailMessage } from "./safe-email";
import { executeTool, type ToolContext } from "./tools";

describe("deliverableEmail", () => {
  it("reserved domains are allowed", () => {
    for (const v of [
      "test.user@example.com",
      "Buyer+1@EXAMPLE.ORG",
      "a@example.net",
      "a@mail.example.com",
      "qa@shop.test",
      "x@foo.invalid",
      "x@host.localhost",
      "x@demo.example",
    ]) {
      assert.equal(deliverableEmail(v), null, v);
    }
  });

  it("values that aren't addresses are allowed (validation tests)", () => {
    for (const v of ["not-an-email", "ali@", "@gmail.com", "ali@gmail", "Ayşe Kaya", "", "5"]) {
      assert.equal(deliverableEmail(v), null, v);
    }
  });

  it("real-looking addresses are caught, inside text too", () => {
    assert.equal(deliverableEmail("ali@gmail.com"), "ali@gmail.com");
    assert.equal(deliverableEmail("ayşe.kaya@şirket.com.tr"), "ayşe.kaya@şirket.com.tr");
    assert.equal(
      deliverableEmail("Hi, please write back to me at jane.doe@outlook.com thanks"),
      "jane.doe@outlook.com",
    );
    // A domain that looks like example.com but isn't reserved
    assert.equal(deliverableEmail("a@example.com.tr"), "a@example.com.tr");
    assert.equal(deliverableEmail("a@notexample.com"), "a@notexample.com");
  });

  it("the repository's test account exactly is allowed, another address on the same domain isn't", () => {
    const accounts = ["QA@customer.com"];
    assert.equal(deliverableEmail("qa@customer.com", accounts), null);
    assert.equal(deliverableEmail("ceo@customer.com", accounts), "ceo@customer.com");
  });

  it("the message tells the model it isn't the site's bug and what to use", () => {
    const msg = deliverableEmailMessage("ali@gmail.com");
    assert.match(msg, /^Not typed: "ali@gmail\.com"/);
    assert.match(msg, /example\.com/);
    assert.match(msg, /not a problem in the application/);
  });
});

let server: Server;
let base: string;
let browser: Browser;

const PAGE = `<!doctype html><title>Sign up</title>
<label>Email <input type="email" id="email"></label>
<label>Message <textarea id="msg"></textarea></label>
<label>Password <input type="password" id="pw"></label>`;

before(async () => {
  server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(PAGE);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  browser = await chromium.launch({ headless: true });
});

after(async () => {
  await browser.close();
  await new Promise<void>((r) => server.close(() => r()));
});

async function open() {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(base);
  const ctx: ToolContext = {
    page,
    baseUrl: base,
    packs: [],
    activeFrame: null,
    accounts: [{ label: "Customer", username: "qa@customer.com", password: "x" }],
  };
  return { page, ctx, close: () => context.close() };
}

const fill = (name: string, value: string) => ({ role: "textbox", name, value });

describe("fill and real email addresses", { timeout: 60_000 }, () => {
  it("a real-looking address is never typed; a reserved address and the test account are", async () => {
    const { page, ctx, close } = await open();
    try {
      await assert.rejects(
        executeTool(ctx, "fill", fill("Email", "ali@gmail.com")),
        /^Error: Not typed: "ali@gmail\.com"/,
      );
      assert.equal(await page.locator("#email").inputValue(), "");
      await assert.rejects(
        executeTool(ctx, "fill", fill("Message", "Contact jane@outlook.com")),
        /Not typed: "jane@outlook\.com"/,
      );
      assert.equal(await page.locator("#msg").inputValue(), "");

      await executeTool(ctx, "fill", fill("Email", "test.user@example.com"));
      assert.equal(await page.locator("#email").inputValue(), "test.user@example.com");
      await executeTool(ctx, "fill", fill("Email", "qa@customer.com"));
      assert.equal(await page.locator("#email").inputValue(), "qa@customer.com");
    } finally {
      await close();
    }
  });

  it("password fields aren't checked: a password containing @ is typed", async () => {
    const { page, ctx, close } = await open();
    try {
      await executeTool(ctx, "fill", { role: "textbox", name: "Password", value: "me@home.com" });
      assert.equal(await page.locator("#pw").inputValue(), "me@home.com");
    } finally {
      await close();
    }
  });
});
