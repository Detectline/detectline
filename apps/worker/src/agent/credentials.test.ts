/** The test account's password is only typed on the tested site and into a password field. */
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import type { Page } from "playwright";

process.env.ALLOW_PRIVATE_TARGETS = "true";
const { openSession } = await import("../browser/session");
const { executeTool } = await import("./tools");
const { canUseAccountOn } = await import("../access");
type Session = Awaited<ReturnType<typeof openSession>>;

const PASSWORD = "correct-horse-9";
const FORM = `<!doctype html><h1>Sign in</h1>
  <input type="text" aria-label="Email">
  <input type="password" aria-label="Password">
  <input type="text" aria-label="Shown" autocomplete="current-password">
  <input type="text" aria-label="Search">`;

let server: Server;
let session: Session;
let site = "";
let evil = "";

before(async () => {
  server = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    if (req.url === "/frame") res.end(`<h1>Host</h1><iframe name="f" src="${evil}/form"></iframe>`);
    else if (req.url === "/srcdoc") res.end(`<iframe name="f" srcdoc='${FORM}'></iframe>`);
    else res.end(FORM);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  site = `http://127.0.0.1:${port}`;
  evil = `http://localhost:${port}`;
  session = await openSession(true);
});

after(async () => {
  await session.close();
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});

const run = (page: Page, over: Record<string, unknown> = {}, loginUrl?: string, frame?: string) =>
  executeTool(
    {
      page,
      baseUrl: site,
      packs: [],
      accounts: [
        {
          label: "Customer",
          username: "u@x.test",
          password: PASSWORD,
          ...(loginUrl ? { loginUrl } : {}),
        },
      ],
      ...(frame ? { activeFrame: page.frame(frame) } : {}),
    },
    "fill_credential",
    { account: "Customer", field: "password", role: "textbox", name: "Password", ...over },
  );

/** Is there account info in any field on the page (and in iframes)? */
async function typedAnywhere(page: Page): Promise<boolean> {
  for (const f of page.frames()) {
    const inputs = f.locator("input");
    for (let i = 0; i < (await inputs.count()); i += 1) {
      if ([PASSWORD, "u@x.test"].includes(await inputs.nth(i).inputValue())) return true;
    }
  }
  return false;
}

describe("fill_credential", { timeout: 60_000 }, () => {
  it("the password and username are typed on the tested site", async () => {
    await session.page.goto(`${site}/login`);
    await run(session.page);
    assert.equal(await session.page.getByLabel("Password").inputValue(), PASSWORD);
    await run(session.page, { field: "username", name: "Email" });
    assert.equal(await session.page.getByLabel("Email").inputValue(), "u@x.test");
    // A password field turned into text with "Show password"
    await run(session.page, { name: "Shown" });
    assert.equal(await session.page.getByLabel("Shown").inputValue(), PASSWORD);
  });

  it("neither password nor username is typed on another site", async () => {
    await session.page.goto(`${evil}/login`);
    await assert.rejects(run(session.page), /cannot be used on localhost/);
    await assert.rejects(run(session.page, { field: "username", name: "Email" }), /cannot be used/);
    assert.equal(await typedAnywhere(session.page), false);
  });

  it("not typed into another site's iframe; typed into the page's own srcdoc iframe", async () => {
    await session.page.goto(`${site}/frame`);
    await session.page.frameLocator("iframe").getByText("Sign in").waitFor();
    await assert.rejects(run(session.page, {}, undefined, "f"), /cannot be used/);
    assert.equal(await typedAnywhere(session.page), false);

    await session.page.goto(`${site}/srcdoc`);
    await session.page.frameLocator("iframe").getByText("Sign in").waitFor();
    await run(session.page, {}, undefined, "f");
    assert.equal(await typedAnywhere(session.page), true);
  });

  it("typed on the account's own sign-in page", async () => {
    await session.page.goto(`${evil}/login`);
    await run(session.page, {}, `${evil}/login`);
    assert.equal(await typedAnywhere(session.page), true);
  });

  it("the password isn't typed into a visible text field and isn't in the error message", async () => {
    await session.page.goto(`${site}/login`);
    await assert.rejects(run(session.page, { name: "Search" }), (e: Error) => {
      assert.match(e.message, /not a password field/);
      assert.ok(!e.message.includes(PASSWORD));
      return true;
    });
    assert.equal(await typedAnywhere(session.page), false);
  });
});

describe("canUseAccountOn", () => {
  const ok = (page: string, base: string, loginUrl?: string) =>
    canUseAccountOn(page, base, {
      label: "a",
      username: "u",
      password: "p",
      ...(loginUrl ? { loginUrl } : {}),
    });

  it("same site: switching to https and www are accepted", () => {
    assert.ok(ok("https://shop.test/login", "https://shop.test/"));
    assert.ok(ok("https://shop.test/login", "http://shop.test/"));
    assert.ok(ok("https://www.shop.test/login", "https://shop.test/"));
    assert.ok(ok("https://shop.test/login", "https://www.shop.test/"));
  });

  it("similar addresses, subdomains and downgrading from https to http are rejected", () => {
    for (const p of [
      "https://shop.test.evil.com/",
      "https://evilshop.test/",
      "https://auth.shop.test/",
      "http://shop.test/",
      "https://shop.test:8443/",
      "https://shop.test@evil.com/",
      "data:text/html,x",
      "about:blank",
      "",
    ]) {
      assert.equal(ok(p, "https://shop.test/"), false, p);
    }
  });

  it("loginUrl: absolute or relative address", () => {
    assert.ok(ok("https://auth.test/x", "https://shop.test/", "https://auth.test/login"));
    assert.ok(ok("https://shop.test/x", "https://shop.test/", "/login"));
    assert.equal(ok("https://other.test/", "https://shop.test/", "https://auth.test/l"), false);
  });
});
