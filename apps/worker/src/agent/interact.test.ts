/**
 * The hover and upload_file tools: real Chromium + a local server. The page writes the selected file's
 * name, type and size on screen; the tests check the result the agent will see.
 */
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { chromium, type Browser } from "playwright";
import { executeTool, toolDefinitions, type ToolContext } from "./tools";
import { sampleFile } from "./upload";

let server: Server;
let base: string;
let browser: Browser;

const SHOW_FILE = `(e) => { const f = e.target.files[0]; document.getElementById('out').textContent = f.name + ' ' + f.type + ' ' + f.size; }`;

const PAGE = `<!doctype html><title>Profile</title>
<style>
  #menu ul { display: none } #menu:hover ul { display: block }
  #hidden-input { display: none }
</style>
<nav id="menu"><button>Categories</button><ul><li><a href="#shoes">Shoes</a></li></ul></nav>
<label>Avatar <input type="file" id="avatar"></label>
<label for="hidden-input">Invoice</label><input type="file" id="hidden-input">
<button id="pick" onclick="document.getElementById('hidden-input').click()">Choose document</button>
<button>Not a picker</button>
<p id="out">no file</p>
<script>
  document.getElementById('avatar').addEventListener('change', ${SHOW_FILE});
  document.getElementById('hidden-input').addEventListener('change', ${SHOW_FILE});
</script>`;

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
  const ctx: ToolContext = { page, baseUrl: base, packs: [], activeFrame: null };
  return { page, ctx, close: () => context.close() };
}

describe("hover ve upload_file", { timeout: 60_000 }, () => {
  it("tool definitions are shown to the model", () => {
    const names = toolDefinitions.map((t) => t.name);
    assert.ok(names.includes("hover"));
    assert.ok(names.includes("upload_file"));
  });

  it("a link in a menu opened by hover becomes visible and clickable", async () => {
    const { page, ctx, close } = await open();
    try {
      assert.equal(await page.getByRole("link", { name: "Shoes" }).isVisible(), false);
      const out = await executeTool(ctx, "hover", { role: "button", name: "Categories" });
      assert.equal(out.text, 'Hovered over button "Categories"');
      assert.equal(await page.getByRole("link", { name: "Shoes" }).isVisible(), true);
      await executeTool(ctx, "click", { role: "link", name: "Shoes" });
      assert.match(page.url(), /#shoes$/);
    } finally {
      await close();
    }
  });

  it("a sample image is uploaded to a labeled visible file field", async () => {
    const { page, ctx, close } = await open();
    try {
      const png = sampleFile("image");
      const out = await executeTool(ctx, "upload_file", {
        role: "button",
        name: "Avatar",
        kind: "image",
      });
      assert.match(out.text, /^Uploaded detectline-sample\.png \(image\/png, \d+ bytes\)/);
      assert.equal(
        await page.locator("#out").textContent(),
        `detectline-sample.png image/png ${png.buffer.length}`,
      );
    } finally {
      await close();
    }
  });

  it("the file chooser is caught with a button opening a hidden input; the hidden field is found by its label too", async () => {
    const { page, ctx, close } = await open();
    try {
      await executeTool(ctx, "upload_file", {
        role: "button",
        name: "Choose document",
        kind: "pdf",
      });
      assert.match(
        (await page.locator("#out").textContent()) ?? "",
        /^detectline-sample\.pdf application\/pdf \d+$/,
      );

      await executeTool(ctx, "upload_file", { role: "textbox", name: "Invoice", kind: "text" });
      assert.match(
        (await page.locator("#out").textContent()) ?? "",
        /^detectline-sample\.txt text\/plain \d+$/,
      );
    } finally {
      await close();
    }
  });

  it("an element that opens no file chooser and an unknown type give a clear error", async () => {
    const { ctx, close } = await open();
    try {
      await assert.rejects(
        executeTool(ctx, "upload_file", { role: "button", name: "Not a picker", kind: "image" }),
        /did not open a file picker/,
      );
      await assert.rejects(
        executeTool(ctx, "upload_file", { role: "button", name: "Avatar", kind: "exe" }),
        /Unknown file kind "exe"/,
      );
      await assert.rejects(
        executeTool(ctx, "upload_file", { role: "button", name: "Missing", kind: "image" }),
        /No button "Missing" found/,
      );
    } finally {
      await close();
    }
  });
});
