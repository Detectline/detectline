/**
 * Helper code embedded at the end of the repro file (repro.ts): it runs on the developer's
 * machine, inside Playwright Test.
 *
 * It **must behave exactly like** the agent's tools (apps/worker/src/agent/tools.ts, upload.ts,
 * browser/tabs.ts, page-problems.ts): amount formats (1.080,00 = 1080), digit boundaries ("80 TL"
 * doesn't match inside "180 TL"), labelled amount rows, 3 s re-checks, dialog answers, finding
 * tabs and iframes, sample files. Otherwise the file would fail where Detectline said "passed",
 * or the other way round.
 *
 * So it's a copy, and drift breaks tests: apps/worker/src/repro/helpers.test.ts compares these
 * functions with the worker's real ones on hundreds of inputs, and repro.loop.test.ts actually
 * runs a generated file. When the worker's behavior changes, this has to change too.
 *
 * The code is kept as plain text (String.raw) and written to the generated file as is. It uses no
 * backticks; if a regex needs "$" and "{" next to each other, write `${"$"}{`.
 * Comments are in English for the developer reading the file.
 */
export const REPRO_HELPERS_SOURCE = String.raw`// ---------------------------------------------------------------------------
// Detectline helpers. They behave exactly like the Detectline agent's tools, so this file
// passes and fails where the Detectline run did. Do not edit them to make a check pass.
// ---------------------------------------------------------------------------

const DL_ASSERT_WAIT_MS = 3000;
const DL_SETTLE_TIMEOUT_MS = 2000;
const DL_NEW_TAB_LOAD_TIMEOUT_MS = 5000;
const DL_MAX_TABS = 5;
const DL_NOT_AFTER_DIGITS = "(?<![0-9])(?<![0-9][.,])";
const DL_NOT_BEFORE_DIGITS = "(?![0-9])(?![.,][0-9])";

const DL_SAMPLE_FILES = {
  image: {
    name: "detectline-sample.png",
    mimeType: "image/png",
    base64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  },
  pdf: {
    name: "detectline-sample.pdf",
    mimeType: "application/pdf",
    base64:
      "JVBERi0xLjQKMSAwIG9iajw8L1R5cGUvQ2F0YWxvZy9QYWdlcyAyIDAgUj4+ZW5kb2JqCjIgMCBvYmo8PC9UeXBlL1BhZ2VzL0tpZHNbMyAwIFJdL0NvdW50IDE+PmVuZG9iagozIDAgb2JqPDwvVHlwZS9QYWdlL1BhcmVudCAyIDAgUi9NZWRpYUJveFswIDAgMjAwIDIwMF0+PmVuZG9iagp0cmFpbGVyPDwvUm9vdCAxIDAgUj4+CiUlRU9GCg==",
  },
  text: {
    name: "detectline-sample.txt",
    mimeType: "text/plain",
    base64: "RGV0ZWN0bGluZSBzYW1wbGUgZmlsZSBmb3IgdXBsb2FkIHRlc3RzLgo=",
  },
};

function dlSampleFile(kind) {
  const f = DL_SAMPLE_FILES[kind];
  if (!f) throw new Error("Unknown file kind: " + kind);
  return { name: f.name, mimeType: f.mimeType, buffer: Buffer.from(f.base64, "base64") };
}

function dlNormalizeSpaces(raw) {
  return raw
    .replace(/[\u00a0\s]+/g, " ")
    .trim()
    .toLocaleLowerCase("tr-TR");
}

function dlCanonicalizeAmounts(normalizedText) {
  return normalizedText
    .replace(/\b(\d{1,3}(?:\.\d{3})+),(\d{2})\b/g, (_m, intPart, dec) => {
      const cleanInt = intPart.replace(/\./g, "");
      return dec === "00" ? cleanInt : cleanInt + "." + dec;
    })
    .replace(/\b(\d{1,3}(?:,\d{3})+)\.(\d{2})\b/g, (_m, intPart, dec) => {
      const cleanInt = intPart.replace(/,/g, "");
      return dec === "00" ? cleanInt : cleanInt + "." + dec;
    })
    .replace(/\b(\d{1,3}(?:\.\d{3})+)\b/g, (m) => m.replace(/\./g, ""))
    .replace(/\b(\d+),(\d{1,2})\b/g, (_m, intPart, dec) =>
      dec === "00" ? intPart : intPart + "." + dec,
    )
    .replace(/\b(\d+)\.00\b/g, "$1")
    .replace(/₺/g, "tl")
    .replace(/[\u00a0\s]+/g, " ")
    .trim();
}

function dlEscapeRegex(str) {
  return str.replace(/[.*+?^${"$"}{}()|[\]\\]/g, "\\$&");
}

function dlNumbersIn(text) {
  const canon = dlCanonicalizeAmounts(dlNormalizeSpaces(text));
  return (canon.match(/\d+(?:\.\d+)?/g) ?? []).map(Number);
}

function dlTextMatchesAssertion(pageText, expectedText) {
  const normPage = dlNormalizeSpaces(pageText);
  const normExp = dlNormalizeSpaces(expectedText);
  if (!normExp) return false;
  if (normPage.includes(normExp)) {
    if (!/\d/.test(normExp)) return true;
    const boundedExact = new RegExp(
      DL_NOT_AFTER_DIGITS + dlEscapeRegex(normExp) + DL_NOT_BEFORE_DIGITS,
      "i",
    );
    if (boundedExact.test(normPage)) return true;
  }
  const canonPage = dlCanonicalizeAmounts(normPage);
  const canonExp = dlCanonicalizeAmounts(normExp);
  if (!canonExp) return false;
  if (/\d/.test(canonExp)) {
    const boundedCanon = new RegExp(
      DL_NOT_AFTER_DIGITS + dlEscapeRegex(canonExp) + DL_NOT_BEFORE_DIGITS,
      "i",
    );
    return boundedCanon.test(canonPage);
  }
  return canonPage.includes(canonExp);
}

function dlAmountsOnPage(text) {
  const re =
    /[-−]?\s?(?:[$€£₺]\s?)?\d{1,3}(?:[.,\s]\d{3})*(?:[.,]\d{1,2})?\s?(?:TL|₺|USD|EUR|\$|€|£)?/g;
  const seen = new Set();
  for (const m of text.match(re) ?? []) {
    const v = m.trim();
    if (/\d/.test(v) && v.length > 1) seen.add(v);
    if (seen.size >= 15) break;
  }
  return [...seen];
}

// Runs in the browser: the row that carries the label and an amount
function dlFindLabelledAmountRow(needle) {
  const esc = needle
    .trim()
    .replace(/[.*+?^${"$"}{}()|[\]\\]/g, "\\$&")
    .replace(/\s+/g, "\\s+");
  const wordRe = new RegExp("(^|[^\\p{L}\\p{N}])" + esc + "(?![\\p{L}\\p{N}])", "iu");
  const startsRe = new RegExp("^[\\s*•:–-]*" + esc + "(?![\\p{L}\\p{N}])", "iu");
  const money = /\d[\d.,\s]*[.,]\d{2}(?!\d)|\d+\s?(?:TL|₺|\$|€|£|USD|EUR)/;
  const all = Array.from(document.body.querySelectorAll("*"));
  const hits = all.filter((el) => wordRe.test(el.innerText ?? ""));
  const leaves = hits.filter((el) => !hits.some((o) => o !== el && el.contains(o)));
  let best = null;
  for (const leaf of leaves) {
    let node = leaf;
    for (let i = 0; i < 4 && node; i++) {
      const text = (node.innerText ?? "").trim();
      if (money.test(text.replace(wordRe, " "))) {
        const starts = startsRe.test(text);
        if (
          best === null ||
          (starts && !best.starts) ||
          (starts === best.starts && text.length < best.text.length)
        ) {
          best = { text, starts };
        }
        break;
      }
      node = node.parentElement;
    }
  }
  return best?.text ?? null;
}

function dlIsOwnScriptError(err, origin) {
  return ((err.stack ?? "") + "\n" + err.message).includes(origin);
}

const dlSleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function detectline(firstPage, cfg) {
  const context = firstPage.context();
  const origin = new URL(cfg.baseUrl).origin;
  const state = { page: firstPage, frame: null, dialog: "accept", freshTab: null };
  const pages = [];
  const openers = new Map();
  const inflight = new Set();
  const siteErrors = [];

  const bypass = process.env.VERCEL_AUTOMATION_BYPASS_SECRET;
  if (bypass) {
    // Only requests to the site under test get the protection bypass header
    await context.route("**/*", (route) => {
      let sameOrigin = false;
      try {
        sameOrigin = new URL(route.request().url()).origin === origin;
      } catch {}
      if (!sameOrigin) return route.continue();
      return route.continue({
        headers: {
          ...route.request().headers(),
          "x-vercel-protection-bypass": bypass,
          "x-vercel-set-bypass-cookie": "samesitenone",
        },
      });
    });
  }

  const isSameOrigin = (url) => {
    try {
      return new URL(url).origin === origin;
    } catch {
      return false;
    }
  };
  context.on("request", (req) => {
    if (isSameOrigin(req.url())) inflight.add(req);
  });
  context.on("requestfinished", (req) => inflight.delete(req));
  context.on("requestfailed", (req) => inflight.delete(req));
  context.on("response", (res) => {
    if (res.status() < 500 || !isSameOrigin(res.url())) return;
    const line = res.request().method() + " " + new URL(res.url()).pathname + " returned " + res.status();
    if (!siteErrors.includes(line)) siteErrors.push(line);
  });
  context.on("weberror", (webError) => {
    const err = webError.error();
    if (!dlIsOwnScriptError(err, origin)) return;
    const line = (err.name + ": " + err.message).replace(/\s+/g, " ").trim().slice(0, 300);
    if (!siteErrors.includes(line)) siteErrors.push(line);
  });

  const activate = (page) => {
    state.page = page;
    state.frame = null;
  };
  const track = (page) => {
    pages.push(page);
    page.setDefaultTimeout(15000);
    page.setDefaultNavigationTimeout(30000);
    page.on("dialog", (dialog) => {
      const type = dialog.type();
      const answer = type === "beforeunload" ? "accept" : state.dialog;
      const done =
        answer === "accept"
          ? dialog.accept(type === "prompt" ? dialog.defaultValue() : undefined)
          : dialog.dismiss();
      done.catch(() => {});
    });
    page.on("close", () => {
      const index = pages.indexOf(page);
      if (index === -1) return;
      pages.splice(index, 1);
      if (state.freshTab === page) state.freshTab = null;
      if (page === state.page && pages.length > 0) {
        const opener = openers.get(page);
        activate(opener && pages.includes(opener) ? opener : pages[pages.length - 1]);
      }
      openers.delete(page);
    });
  };
  track(firstPage);
  context.on("page", (page) => {
    if (pages.includes(page)) return;
    if (pages.length >= DL_MAX_TABS) {
      const victim = pages.find((p, i) => i > 0 && p !== state.page);
      if (victim) victim.close().catch(() => {});
    }
    openers.set(page, state.page);
    page.opener().then(
      (real) => {
        if (real) openers.set(page, real);
      },
      () => {},
    );
    track(page);
    state.freshTab = page;
    activate(page);
  });

  // After every step, like the agent: wait for the site's own requests, then for a new tab
  const settle = async () => {
    const deadline = Date.now() + DL_SETTLE_TIMEOUT_MS;
    while (inflight.size > 0 && Date.now() < deadline) await dlSleep(50);
    await dlSleep(50);
    const fresh = state.freshTab;
    state.freshTab = null;
    if (fresh && !fresh.isClosed()) {
      await fresh
        .waitForLoadState("domcontentloaded", { timeout: DL_NEW_TAB_LOAD_TIMEOUT_MS })
        .catch(() => {});
    }
  };
  const target = () => {
    if (state.frame && !state.frame.isDetached()) return state.frame;
    state.frame = null;
    return state.page;
  };
  const step = async (dialog, fn) => {
    state.dialog = dialog === "dismiss" ? "dismiss" : "accept";
    const out = await fn();
    await settle();
    return out;
  };
  const readBody = async (t) =>
    (await t
      .locator("body")
      .innerText({ timeout: 5000 })
      .catch(() => t.locator("body").textContent())) ?? "";

  return {
    goto: (url) =>
      step("accept", async () => {
        const to = new URL(url, cfg.baseUrl);
        if (to.protocol !== "http:" && to.protocol !== "https:") {
          throw new Error("Cannot open this kind of address: " + to.protocol);
        }
        state.frame = null;
        await state.page.goto(to.toString());
      }),

    click: (role, name, opts = {}) =>
      step(opts.dialog, async () => {
        const page = state.page;
        try {
          await target().getByRole(role, { name }).first().click({ timeout: 10000 });
        } catch (err) {
          // The click closed the window (for example a payment popup calling window.close())
          if (!(page.isClosed() && /closed/i.test(String(err)))) throw err;
        }
      }),

    fill: (role, name, value) =>
      step("accept", async () => {
        const locator = target().getByRole(role, { name }).first();
        await locator.waitFor({ state: "visible", timeout: 10000 });
        await locator.fill(value, { timeout: 10000 });
      }),

    hover: (role, name) =>
      step("accept", () => target().getByRole(role, { name }).first().hover({ timeout: 10000 })),

    selectOption: (name, option) =>
      step("accept", async () => {
        const locator = target().getByRole("combobox", { name }).first();
        await locator.waitFor({ state: "visible", timeout: 10000 });
        try {
          await locator.selectOption({ label: option }, { timeout: 5000 });
        } catch {
          await locator.selectOption({ value: option }, { timeout: 5000 });
        }
      }),

    pressKey: (key, opts = {}) => step(opts.dialog, () => state.page.keyboard.press(key)),

    waitFor: (opts) =>
      step("accept", async () => {
        const t = target();
        const requested = Number(opts.timeoutMs ?? 5000);
        const timeout = Number.isFinite(requested) ? Math.min(15000, Math.max(500, requested)) : 5000;
        if (opts.text) {
          await t.getByText(opts.text).first().waitFor({ state: "visible", timeout });
          return;
        }
        const loc = opts.name ? t.getByRole(opts.role, { name: opts.name }) : t.getByRole(opts.role);
        await loc.first().waitFor({ state: "visible", timeout });
      }),

    assertText: (expected, opts = {}) =>
      step("accept", async () => {
        const t = target();
        const negate = Boolean(opts.negate);
        const deadline = Date.now() + DL_ASSERT_WAIT_MS;
        let bodyText = await readBody(t);
        let matched = dlTextMatchesAssertion(bodyText, expected);
        while (matched === negate && Date.now() < deadline) {
          await dlSleep(300);
          bodyText = await readBody(t);
          matched = dlTextMatchesAssertion(bodyText, expected);
        }
        let message;
        if (negate) {
          message = 'Text that should not be shown is on the page: "' + expected + '"';
        } else {
          const amounts = dlAmountsOnPage(bodyText);
          message =
            'Expected text not found: "' + expected + '".' +
            (amounts.length ? " Amounts on the page: " + amounts.join(" | ") : "");
        }
        expect.soft(matched !== negate, message).toBe(true);
      }),

    checkAmount: (label, expected, formula) =>
      step("accept", async () => {
        const t = target();
        const readRow = () => t.evaluate(dlFindLabelledAmountRow, label);
        const shows = (r) =>
          r !== null &&
          dlNumbersIn(r.replace(new RegExp(dlEscapeRegex(label), "i"), " ")).some(
            (n) => Math.abs(Math.abs(n) - Math.abs(expected)) < 0.005,
          );
        const deadline = Date.now() + DL_ASSERT_WAIT_MS;
        let row = await readRow();
        while (!shows(row) && Date.now() < deadline) {
          await dlSleep(300);
          row = await readRow();
        }
        const fmt = expected.toLocaleString("en-US", {
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        });
        const message =
          row === null
            ? 'No row labelled "' + label + '" with an amount on the page'
            : '"' + row.replace(/\s+/g, " ").trim().slice(0, 160) + '" does not match the expected ' +
              fmt + " (= " + formula + ")";
        expect.soft(shows(row), message).toBe(true);
      }),

    switchToFrame: (rawTarget) =>
      step("accept", async () => {
        if (!rawTarget || rawTarget.toLowerCase() === "main" || rawTarget.toLowerCase() === "top") {
          state.frame = null;
          return;
        }
        const needle = rawTarget.toLowerCase();
        // The agent switches to a frame after seeing the page; the file runs steps back to back without
        // waiting, so the frame may not have loaded yet: keep looking for 5 s
        const deadline = Date.now() + 5000;
        let matched;
        while (!matched) {
        const childFrames = state.page
          .frames()
          .filter((f) => f !== state.page.mainFrame() && !f.isDetached());
        for (const frame of childFrames) {
          if (frame.name().toLowerCase().includes(needle) || frame.url().toLowerCase().includes(needle)) {
            matched = frame;
            break;
          }
          try {
            const el = await frame.frameElement();
            const attrs = await el.evaluate((node) =>
              typeof node.getAttribute !== "function"
                ? []
                : [
                    node.getAttribute("title") ?? "",
                    node.getAttribute("aria-label") ?? "",
                    node.getAttribute("id") ?? "",
                    node.getAttribute("name") ?? "",
                  ],
            );
            if (attrs.some((a) => a.toLowerCase().includes(needle))) {
              matched = frame;
              break;
            }
          } catch {}
        }
        if (!matched && /^(i?frame|payment|form)$/i.test(rawTarget) && childFrames.length === 1) {
          matched = childFrames[0];
        }
        if (matched) break;
        if (Date.now() > deadline) throw new Error('No iframe matches "' + rawTarget + '"');
        await new Promise((r) => setTimeout(r, 200));
        }
        state.frame = matched;
      }),

    switchTab: (index) =>
      step("accept", async () => {
        const page = pages[index];
        if (!Number.isInteger(index) || !page) throw new Error("There is no tab " + index);
        activate(page);
        await page.bringToFront().catch(() => {});
      }),

    upload: (role, name, kind) =>
      step("accept", async () => {
        const file = dlSampleFile(kind);
        const t = target();
        const byRole = t.getByRole(role, { name }).first();
        const isFileInput = (loc) =>
          loc
            .evaluate((el) => el instanceof HTMLInputElement && el.type === "file")
            .then(Boolean)
            .catch(() => false);
        if ((await byRole.count()) === 0) {
          const inputs = t.locator('input[type="file"]');
          const n = name.trim().toLowerCase();
          for (let i = 0; i < Math.min(await inputs.count(), 20); i++) {
            const input = inputs.nth(i);
            const matches = await input
              .evaluate(
                (el, needle) =>
                  [
                    ...Array.from(el.labels ?? []).map((l) => l.textContent),
                    el.getAttribute("aria-label"),
                    el.getAttribute("name"),
                    el.id,
                  ].some((v) => (v ?? "").trim().toLowerCase().includes(needle)),
                n,
              )
              .catch(() => false);
            if (matches) {
              await input.setInputFiles(file, { timeout: 10000 });
              return;
            }
          }
          throw new Error("No " + role + ' "' + name + '" found to upload a file to.');
        }
        if (await isFileInput(byRole)) {
          await byRole.setInputFiles(file, { timeout: 10000 });
          return;
        }
        const [chooser] = await Promise.all([
          state.page.waitForEvent("filechooser", { timeout: 5000 }),
          byRole.click({ timeout: 10000 }),
        ]);
        await chooser.setFiles(file, { timeout: 10000 });
      }),

    // Detectline also reports the site's own server errors (5xx) and JavaScript errors.
    // They are listed here as annotations; they do not fail this test.
    reportSiteErrors: async () => {
      await settle();
      for (const line of siteErrors) {
        test.info().annotations.push({ type: "Detectline: site error", description: line });
        console.warn("[detectline] site error: " + line);
      }
    },
  };
}
`;
