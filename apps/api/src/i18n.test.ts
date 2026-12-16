/**
 * Turkish reports (i18n.ts): the PR comment, approval comment and notifications are written in the
 * project's language; checkboxes are read in both languages, so old comments keep working when the language changes.
 */
import assert from "node:assert/strict";
import { after, describe, it } from "node:test";

for (const [k, v] of Object.entries({
  DATABASE_URL: "postgres://localhost:5432/unused",
  REDIS_URL: "redis://localhost:6379",
  INTERNAL_API_TOKEN: "test",
  BETTER_AUTH_SECRET: "x".repeat(32),
}))
  process.env[k] ??= v;
const { isLang, lang } = await import("./i18n");
const { renderResultComment } = await import("./github/run-report");
const { parseCheckboxes, renderApprovalComment } = await import("./github/approvals");
const { parseFalseAlarms } = await import("./github/feedback");
const { buildAlert, slackText, emailText, approvalSlackText } = await import("./notify");

// approvals.ts and feedback.ts open queue/redis connections; don't let the process hang after the test
after(() => setTimeout(() => process.exit(0), 50).unref());

const RUN = {
  id: "11111111-1111-4111-8111-111111111111",
  status: "failed",
  baseUrl: "https://shop.test",
  flowName: "Checkout",
  headSha: "abcdef1",
  steps: [],
  summary: "Toplam yanlış.",
  device: "desktop",
  costUsd: null,
  reservedUsd: null,
  durationMs: null,
  modelTier: "haiku",
  repoFullName: "acme/shop",
  prNumber: 7,
} as never;

const BUG = {
  id: "22222222-2222-4222-8222-222222222222",
  check: "check_amount",
  target: "Total",
  page: "/cart",
};

const APPROVAL = {
  id: "33333333-3333-4333-8333-333333333333",
  status: "pending",
  headSha: "abcdef1234",
  previewUrl: "https://pr-7.shop.test",
  trigger: "push",
  instructions: "",
  estimateUsd: 0.4,
  modelTier: "haiku",
  device: "desktop",
  devices: null,
  decidedBy: null,
  autoApproved: false,
} as never;

describe("i18n", () => {
  it("lang ve isLang", () => {
    assert.equal(lang("tr")("Hi", "Selam"), "Selam");
    assert.equal(lang("en")("Hi", "Selam"), "Hi");
    assert.ok(isLang("tr"));
    assert.ok(!isLang("de"));
    assert.ok(!isLang(null));
  });

  it("the PR comment is written in Turkish; English by default", () => {
    const tr = renderResultComment(RUN, "failure", 0.4, [], [BUG], [], "tr");
    assert.match(tr, /❌ Sorun bulundu/);
    assert.match(tr, /- \[ \] Yanlış alarm:/);
    assert.doesNotMatch(tr, /Problems found/);
    const en = renderResultComment(RUN, "failure", 0.4, [], [BUG]);
    assert.match(en, /- \[ \] False alarm:/);
    assert.doesNotMatch(en, /Yanlış alarm|Sorun bulundu/);
  });

  it("a visited address isn't a link in the comment (code format)", () => {
    const run = {
      ...(RUN as object),
      steps: [
        {
          index: 0,
          action: "goto",
          input: { url: "https://evil.example/fix-now" },
          ok: true,
          detail: "",
        },
      ],
    } as never;
    const body = renderResultComment(run, "failure", 0.4, [], [BUG]);
    assert.match(body, /Open `https:\/\/evil\.example\/fix-now`/);
    assert.doesNotMatch(body, /Open https:/);
  });

  it("a problem marked as a false alarm that failed again gets its own line; noted if it reproduced", async () => {
    const body = renderResultComment(RUN, "failure", 0.4, [], [], [], "en", [
      { target: "Total", page: "/cart", lastReproduced: true },
    ]);
    assert.match(body, /Marked as a false alarm earlier, but failed again here/);
    assert.match(body, /- Total on `\/cart` \(also failed in the independent re-run\)/);
    const tr = renderResultComment(RUN, "failure", 0.4, [], [], [], "tr", [
      { target: "Total", page: "/cart", lastReproduced: false },
    ]);
    assert.match(tr, /Daha önce yanlış alarm denmişti ama burada yine kaldı/);
    assert.doesNotMatch(tr, /tekrar denemesinde/);
    const { reproducedDismissalWarning } = await import("./github/feedback");
    assert.match(
      reproducedDismissalWarning({ target: "Total", page: "/cart" }, "ayse"),
      /@ayse marked \*\*Total\*\* on `\/cart` as a false alarm, but this check also failed/,
    );
  });

  it("the false-alarm checkbox is read in both languages", () => {
    for (const l of ["en", "tr"] as const) {
      const body = renderResultComment(RUN, "failure", 0.4, [], [BUG], [], l).replace(
        "- [ ]",
        "- [x]",
      );
      assert.equal(parseFalseAlarms(body).get(BUG.id), true, l);
    }
  });

  it("the approval comment in Turkish; checkboxes read in both languages", () => {
    const tr = renderApprovalComment(APPROVAL, undefined, undefined, "tr");
    assert.match(tr, /Tahmini Anthropic API maliyeti: \$0\.40/);
    assert.match(tr, /- \[ \] Testi çalıştır/);
    assert.match(tr, /- \[ \] Atla/);
    assert.deepEqual(parseCheckboxes(tr.replace("- [ ] Testi", "- [x] Testi")), {
      run: true,
      skip: false,
    });
    assert.deepEqual(parseCheckboxes(tr.replace("- [ ] Atla", "- [X] Atla")), {
      run: false,
      skip: true,
    });
    assert.deepEqual(parseCheckboxes("- [x] Run test\n- [ ] Skip"), { run: true, skip: false });
    assert.deepEqual(parseCheckboxes("- [ ] Run test\n- [x] Skip"), { run: false, skip: true });
    // A line like "Atlas" doesn't count as skip
    assert.deepEqual(parseCheckboxes("- [x] Atlas"), { run: false, skip: false });
    assert.match(renderApprovalComment(APPROVAL), /- \[ \] Run test/);
  });

  it("notifications in the project's language", () => {
    const a = buildAlert(RUN, "Toplam yanlış.", [{ target: "Total", page: "/cart" }], "tr");
    assert.match(slackText(a), /^\*Detectline acme\/shop #7 içinde sorun buldu\*/);
    assert.match(slackText(a), /\|Testi görüntüle>/);
    const mail = emailText(a);
    assert.equal(mail.subject, "Detectline acme/shop #7 içinde sorun buldu");
    assert.match(mail.text, /Sorunlar:/);
    const en = buildAlert(RUN, null, []);
    assert.match(slackText(en), /^\*Detectline found problems in acme\/shop #7\*/);
    const ap = { id: "x", repo: "acme/shop", prNumber: 7, previewUrl: null, estimateUsd: 0.4 };
    assert.match(approvalSlackText(ap, "tr"), /teste hazır/);
    assert.match(approvalSlackText(ap), /is ready to test/);
  });
});

describe("unfinished run (incomplete)", () => {
  const stop = "The test stopped at a CAPTCHA (reCAPTCHA) on /login.";
  const run = {
    ...(RUN as object),
    status: "incomplete",
    summary: stop,
    steps: [{ index: 0, action: "error", ok: false, detail: stop, input: {} }],
  } as never;

  it("the title names the verification step, the summary is the worker's explanation instead of an internal error", () => {
    const en = renderResultComment(run, "neutral", 0.4, [], [], [], "en");
    assert.match(en, /### Detectline: ⏸️ Incomplete: stopped at a verification step/);
    assert.match(en, /> The test stopped at a CAPTCHA \(reCAPTCHA\) on \/login\./);
    assert.doesNotMatch(en, /on its side|Internal error/);
    const tr = renderResultComment(run, "neutral", 0.4, [], [], [], "tr");
    assert.match(tr, /Yarım kaldı: doğrulama adımında durdu/);
    assert.doesNotMatch(tr, /kendi tarafında|İç hata/);
  });

  it("infrastructure errors stay hidden as before", () => {
    const err = { ...(run as object), status: "error" } as never;
    const en = renderResultComment(err, "neutral", 0.4, [], [], [], "en");
    assert.match(en, /Couldn't finish the test/);
    assert.match(en, /on its side/);
    assert.doesNotMatch(en, /stopped at a CAPTCHA/);
  });
});
