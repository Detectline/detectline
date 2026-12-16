/**
 * The review page in real Chromium: data can't break the page, labeling, progress across reloads, the
 * filter, downloading review.json and continuing from a previous review.
 */
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { after, before, describe, it } from "node:test";
import { type Browser, chromium, type Page } from "playwright";
import { parseReviewFile, type ReviewCard, type ReviewFile } from "./false-alarms";
import { renderReviewPage } from "./review-page";

let browser: Browser;
let dir: string;

before(async () => {
  browser = await chromium.launch();
  dir = await mkdtemp(path.join(tmpdir(), "dl-review-"));
});
after(async () => {
  await browser.close();
  await rm(dir, { recursive: true, force: true });
});

// Malicious text leaked into a run summary: tries to break out of the page and run code
const EVIL = `Total is wrong </script><img src=x onerror="window.__pwned=1"><script>window.__pwned=2</script>${String.fromCharCode(0x2028)}end`;

const card = (n: number, summary: string): ReviewCard => ({
  runId: `00000000-0000-4000-8000-00000000000${n}`,
  capturedAt: `2026-11-2${n}T10:00:00.000Z`,
  site: "shop-git-feat.vercel.app",
  repo: "acme/shop",
  prTitle: "Compact cart",
  device: "galaxy_s24",
  flow: "cart",
  instructions: "Add a shirt and check the total.",
  summary,
  failedSteps: [
    {
      step: 1,
      action: "assert_text",
      input: '{"text":"Total: $59.90"}',
      error: 'Expected text not found: "Total: $59.90"',
    },
  ],
  reproduction: "not_reproduced",
  findings: [],
  autoLabel: "confirmed_bug",
  promptVersion: "sha256:prompt",
});
const CARDS = [card(1, EVIL), card(2, "The checkout link is missing.")];

async function open(file: string, initial?: ReviewFile) {
  await writeFile(file, renderReviewPage(CARDS, initial, { webOrigin: "https://detectline.ai" }));
  const context = await browser.newContext({ acceptDownloads: true });
  const page = await context.newPage();
  const external: string[] = [];
  page.on("request", (r) => {
    if (!r.url().startsWith("file:")) external.push(r.url());
  });
  await page.goto(pathToFileURL(file).href);
  return { page, context, external };
}

const cardOf = (page: Page, n: number) =>
  page.locator(`article[data-run="00000000-0000-4000-8000-00000000000${n}"]`);

describe("review page", { timeout: 60_000 }, () => {
  it("</script> and HTML in the data can't break the page, shown as plain text", async () => {
    const { page, context, external } = await open(path.join(dir, "evil.html"));
    assert.equal(await page.evaluate(() => (window as { __pwned?: number }).__pwned), undefined);
    assert.equal(await page.locator("article").count(), 2, "both cards are drawn");
    assert.equal(await cardOf(page, 1).locator("img").count(), 0);
    const shown = await cardOf(page, 1).locator(".summary").last().textContent();
    assert.equal(shown, EVIL);
    assert.deepEqual(external, [], "the page makes no outside requests");
    await context.close();
  });

  it("labeling, progress across reloads, the filter and downloading review.json", async () => {
    const file = path.join(dir, "review.html");
    const { page, context } = await open(file);
    await cardOf(page, 1).getByRole("button", { name: "False alarm" }).click();
    await cardOf(page, 1).getByLabel("Category").selectOption("timing");
    await cardOf(page, 1).getByLabel("Note").fill("The total updates after 2 s");
    await cardOf(page, 1).getByLabel("Note").blur();
    await cardOf(page, 2).getByRole("button", { name: "Real bug" }).click();
    assert.match(
      (await page.locator("#meta").textContent()) ?? "",
      /2 failed runs · 2 reviewed · 1 real bugs · 1 false alarms · 0 not sure/,
    );

    // Selections persist after a reload
    await page.reload();
    assert.equal(
      await cardOf(page, 1)
        .getByRole("button", { name: "False alarm" })
        .getAttribute("aria-pressed"),
      "true",
    );
    assert.equal(await cardOf(page, 1).getByLabel("Category").inputValue(), "timing");
    await page.locator("#filter").selectOption("todo");
    assert.equal(await page.locator("article").count(), 0);
    assert.equal(await page.locator("#empty").isVisible(), true);
    await page.locator("#filter").selectOption("false_alarm");
    assert.equal(await page.locator("article").count(), 1);

    const [download] = await Promise.all([
      page.waitForEvent("download"),
      page.getByRole("button", { name: /Download/ }).click(),
    ]);
    assert.equal(download.suggestedFilename(), "review.json");
    const saved = path.join(dir, "review.json");
    await download.saveAs(saved);
    const { file: parsed, skipped } = parseReviewFile(JSON.parse(await readFile(saved, "utf8")));
    assert.equal(skipped, 0);
    const r1 = parsed.reviews[CARDS[0]!.runId]!;
    assert.deepEqual(
      { verdict: r1.verdict, category: r1.category, note: r1.note },
      { verdict: "false_alarm", category: "timing", note: "The total updates after 2 s" },
    );
    assert.equal(parsed.reviews[CARDS[1]!.runId]?.verdict, "real_bug");
    await context.close();

    // A page regenerated with the previous review opens where it left off even in an empty browser
    const again = await open(path.join(dir, "again.html"), parsed);
    assert.match(
      (await again.page.locator("#meta").textContent()) ?? "",
      /2 reviewed · 1 real bugs · 1 false alarms/,
    );
    await again.context.close();
  });

  it("the dashboard link goes to the run page", async () => {
    const { page, context } = await open(path.join(dir, "link.html"));
    assert.equal(
      await cardOf(page, 2).getByRole("link", { name: "Open in dashboard" }).getAttribute("href"),
      "https://detectline.ai/dashboard/runs/00000000-0000-4000-8000-000000000002",
    );
    await context.close();
  });
});
