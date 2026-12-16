/**
 * Reports a run's result to GitHub.
 *
 *   started   the "Detectline" check goes in_progress
 *   result    the check completes (passed -> success, failed -> failure, error/incomplete -> neutral,
 *             cancelled -> cancelled, timeout -> timed_out) and a result comment with the steps
 *             and cost goes to the PR. For a run that found a problem, the check text also gets a
 *             section for coding agents (e.g. Claude Ship's PR Steward): failed checks, steps and
 *             the full Playwright test (agentSection)
 *
 * Only runs triggered from GitHub (installation_id set) are reported. Errors are logged and don't
 * affect the response to the worker: the run record stays correct even if GitHub is briefly down.
 */
import { dismissedFailingInRun, openBugsOfRun, rechecksOf } from "../runs/bug-memory";
import { finalChecks } from "../runs/bug-keys";
import { checkKey, projectFlaky } from "../runs/flaky";
import { eq } from "drizzle-orm";
import type { FastifyBaseLogger } from "fastify";
import {
  DEVICE_LABEL,
  MODEL_LABEL,
  RunDevice,
  buildReproSpec,
  type StepResult,
} from "@detectline/shared";
import { db } from "../db/client";
import { approvals, runs, type KnownBugRow } from "../db/schema";
import { suspectsOfRun } from "../runs/impact";
import { githubApp, installationOctokit } from "./app";
import { splitRepo } from "./approvals";
import { tierOf } from "../costs";
import { env } from "../env";
import { notifyRunFinished } from "../notify";
import { lang, reportLanguageOf, type Lang } from "../i18n";
import { trackBackground } from "../background";

type Run = typeof runs.$inferSelect;
type Conclusion = "success" | "failure" | "neutral" | "cancelled" | "timed_out";

const MAX_STEPS_SHOWN = 50;

/**
 * Keeps text from the page or the model from acting as markdown/HTML in the comment, mentioning
 * anyone (@) or breaking the table layout.
 */
export function clean(text: string, max = 200): string {
  const s = text
    .replace(/\s+/g, " ")
    .replace(/[<>]/g, (c) => (c === "<" ? "&lt;" : "&gt;"))
    .replace(/\|/g, "\\|")
    .replace(/`/g, "'")
    .replace(/@/g, "@​")
    .trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

const str = (v: unknown) => (typeof v === "string" ? v : "");

/** A value-free description of the step (typed values never reach the comment). */
/** Appended to the step label when the agent answered "Cancel" to a dialog (on_dialog: dismiss). */
const cancelSuffix = (i: Record<string, unknown>, l: Lang = "en") =>
  i.on_dialog === "dismiss"
    ? lang(l)(" (answering Cancel to its dialog)", " (penceresine İptal diyerek)")
    : "";
const SAMPLE_KIND: Record<string, string> = { image: "image", pdf: "PDF", text: "text file" };
const SAMPLE_KIND_TR: Record<string, string> = {
  image: "görsel",
  pdf: "PDF",
  text: "metin dosyası",
};

export function describeStep(step: StepResult, l: Lang = "en"): string {
  const i = step.input ?? {};
  const L = lang(l);
  switch (step.action) {
    case "goto":
      // As code: GitHub and Slack don't link it. If the agent followed an external address shown
      // by a malicious page, it shouldn't appear as a clickable link in the comment (worker: agent/links.ts)
      return `${L("Open", "Aç:")} \`${clean(str(i.url) || "/", 120)}\``;
    case "click":
      return `${L("Click", "Tıkla:")} ${clean(str(i.role), 30)} "${clean(str(i.name), 80)}"${cancelSuffix(i, l)}`;
    case "hover":
      return `${L("Hover over", "Üzerine gel:")} ${clean(str(i.role), 30)} "${clean(str(i.name), 80)}"`;
    case "upload_file":
      return l === "tr"
        ? `Örnek ${SAMPLE_KIND_TR[str(i.kind)] ?? "dosya"} yükle: ${clean(str(i.role), 30)} "${clean(str(i.name), 80)}"`
        : `Upload a sample ${SAMPLE_KIND[str(i.kind)] ?? "file"} to ${clean(str(i.role), 30)} "${clean(str(i.name), 80)}"`;
    case "switch_tab":
      return `${L("Switch to tab", "Sekmeye geç:")} ${clean(String(i.tab ?? ""), 5)}`;
    case "fill":
      return `${L("Fill", "Doldur:")} ${clean(str(i.role), 30)} "${clean(str(i.name), 80)}"`;
    case "fill_credential":
      return l === "tr"
        ? `"${clean(str(i.account), 40)}" test hesabının ${i.field === "password" ? "şifresini" : "kullanıcı adını"} "${clean(str(i.name), 60)}" alanına yaz`
        : `Type the ${i.field === "password" ? "password" : "username"} of test account "${clean(str(i.account), 40)}" into "${clean(str(i.name), 60)}"`;
    case "select_option":
      return l === "tr"
        ? `"${clean(str(i.name), 60)}" içinde "${clean(str(i.option), 60)}" seç`
        : `Select "${clean(str(i.option), 60)}" in "${clean(str(i.name), 60)}"`;
    case "press_key":
      return `${L("Press", "Bas:")} ${clean(str(i.key), 30)}${cancelSuffix(i, l)}`;
    case "wait_for":
      return i.text
        ? `${L("Wait for", "Bekle:")} "${clean(str(i.text), 80)}"`
        : `${L("Wait for", "Bekle:")} ${clean(str(i.role), 30)} "${clean(str(i.name), 60)}"`;
    case "assert_text":
      return `${i.negate ? L("Assert missing", "Olmamalı:") : L("Assert", "Olmalı:")} "${clean(str(i.text), 80)}"`;
    case "check_amount":
      return i.formula
        ? `${L("Check", "Kontrol:")} "${clean(str(i.label), 60)}" = ${clean(str(i.formula), 80)}`
        : `${L("Check", "Kontrol:")} "${clean(str(i.label), 60)}"`;
    case "switch_to_frame":
      return `${L("Switch to frame", "Çerçeveye geç:")} "${clean(str(i.target), 80)}"`;
    case "get_test_card":
      return `${L("Get test card", "Test kartı al")} (${clean(str(i.provider), 30)}, ${clean(str(i.scenario), 30)})`;
    case "get_otp":
      return `${L("Get sandbox OTP", "Sandbox doğrulama kodu al")} (${clean(str(i.provider), 30)})`;
    case "look":
      return i.reason
        ? `${L("Look at the screen", "Ekrana bak")} (${clean(str(i.reason), 80)})`
        : L("Look at the screen", "Ekrana bak");
    case "finish":
      return L("Finish", "Bitir");
    case "error":
      return L("Stopped", "Durdu");
    case "timeout":
      return L("Time limit reached", "Süre doldu");
    case "max_steps":
      return L("Step limit reached", "Adım sınırına ulaşıldı");
    case "repeating_checks":
      return L("Stopped repeating checks", "Tekrarlanan kontroller durduruldu");
    default:
      return clean(step.action, 40);
  }
}

/** Maps the run status to a GitHub check conclusion (success / failure / neutral ...). */
function conclusionFor(run: Run, timedOut: boolean): Conclusion {
  if (timedOut) return "timed_out";
  switch (run.status) {
    case "passed":
      return "success";
    case "failed":
      return "failure";
    case "cancelled":
      return "cancelled";
    case "incomplete":
      // Stopped at a verification screen (CAPTCHA, email confirmation): not a problem, doesn't block the merge
      return "neutral";
    default:
      // The test couldn't finish (infrastructure error): don't block the merge, but don't count it as passed
      return "neutral";
  }
}

const HEADLINE: Record<Conclusion, string> = {
  success: "✅ Passed",
  failure: "❌ Failed",
  neutral: "⚠️ Couldn't finish the test",
  cancelled: "⏹️ Cancelled",
  timed_out: "⏱️ Timed out",
};
const HEADLINE_TR: Record<Conclusion, string> = {
  success: "✅ Geçti",
  failure: "❌ Sorun bulundu",
  neutral: "⚠️ Test tamamlanamadı",
  cancelled: "⏹️ İptal edildi",
  timed_out: "⏱️ Süre doldu",
};
/**
 * An unfinished run (status "incomplete"): the agent stopped at the site's verification screen
 * (CAPTCHA, email confirmation). The check is still neutral, but the title and summary differ from an infrastructure error.
 */
const isIncomplete = (run: Pick<Run, "status">) => run.status === "incomplete";
const INCOMPLETE_HEADLINE = "⏸️ Incomplete: stopped at a verification step";
const INCOMPLETE_HEADLINE_TR = "⏸️ Yarım kaldı: doğrulama adımında durdu";
const headline = (run: Pick<Run, "status">, c: Conclusion, l: Lang) =>
  c === "neutral" && isIncomplete(run)
    ? l === "tr"
      ? INCOMPLETE_HEADLINE_TR
      : INCOMPLETE_HEADLINE
    : (l === "tr" ? HEADLINE_TR : HEADLINE)[c];

function money(n: number): string {
  // Amounts under a cent get 4 decimals (0.0151), others 2 (0.50)
  return n > 0 && n < 0.01 ? `$${n.toFixed(4)}` : `$${n.toFixed(2)}`;
}

// On an infrastructure error the worker's internal message (may contain server details) isn't
// shown to the customer; it stays in the database.
const INTERNAL_ERROR_SUMMARY =
  "Detectline hit a problem on its side and couldn't finish this test. " +
  "Your pull request was not the cause. Comment `@detectline` to try again.";
const INTERNAL_ERROR_SUMMARY_TR =
  "Detectline kendi tarafında bir sorun yaşadı ve bu testi bitiremedi. " +
  "Sebep pull request'iniz değil. Tekrar denemek için `@detectline` yazın.";

/** The summary shown to the customer. */
export function publicSummary(run: Run, conclusion: Conclusion, l: Lang = "en"): string | null {
  // An unfinished run's summary is the worker's own explanation (where and why it stopped): shown
  if (conclusion === "neutral" && !isIncomplete(run))
    return l === "tr" ? INTERNAL_ERROR_SUMMARY_TR : INTERNAL_ERROR_SUMMARY;
  return run.summary ? clean(run.summary, 1000) : null;
}

/** Strips the worker prefix from a step error ("Error: ", "Hata: " on old runs). */
const stepError = (detail: string) => clean(detail.replace(/^(?:Hata|Error):\s*/, ""), 200);

function duration(ms: number | null): string | null {
  if (ms === null) return null;
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

/** The step table in the PR comment (Markdown). Shortened for long runs. */
function stepsTable(
  steps: StepResult[],
  summary: string | null,
  l: Lang = "en",
  /** Unfinished run: the stopping step is the worker's explanation, not an internal error */
  incomplete = false,
): string {
  const L = lang(l);
  const shown = steps.slice(0, MAX_STEPS_SHOWN);
  // Repeated identical steps (same tool, input and result) are shown on one line as "×N"
  const rows: { text: string; ok: boolean; result: string; count: number }[] = [];
  for (const s of shown) {
    let result = "";
    if (s.action === "finish") {
      // The finish step's text isn't repeated when it equals the summary (already shown above)
      if (s.detail !== summary) result = clean(s.detail, 300);
    } else if (s.action === "error" && incomplete) {
      if (s.detail !== summary) result = clean(s.detail, 300);
    } else if (s.action === "error") {
      // The raw text of an infrastructure error (API response etc.) isn't shown to the customer
      result = L("Internal error", "İç hata");
    } else if (!s.ok) {
      result = stepError(s.detail);
    }
    const text = describeStep(s, l);
    const prev = rows[rows.length - 1];
    if (prev && prev.text === text && prev.ok === s.ok && prev.result === result) {
      prev.count += 1;
    } else {
      rows.push({ text, ok: s.ok, result, count: 1 });
    }
  }
  const lines = rows.map(
    (r, i) =>
      `| ${i + 1} | ${r.ok ? "✅" : "❌"} ${r.text}${r.count > 1 ? ` (×${r.count})` : ""} | ${r.result} |`,
  );
  const more =
    steps.length > shown.length
      ? [`| | ${L("…and", "…ve")} ${steps.length - shown.length} ${L("more", "adım daha")} | |`]
      : [];
  return [
    `| # | ${L("Step", "Adım")} | ${L("Result", "Sonuç")} |`,
    "|---|---|---|",
    ...lines,
    ...more,
  ].join("\n");
}

/** Cost line: what the test spent on the team's Anthropic key, model and duration. */
function costLine(run: Run, l: Lang = "en"): string {
  const L = lang(l);
  const parts: string[] = [];
  if (run.costUsd !== null && run.costUsd > 0) {
    parts.push(`**${L("API cost", "API maliyeti")}:** $${run.costUsd.toFixed(2)}`);
  }
  const steps = Array.isArray(run.steps) ? run.steps.length : 0;
  if (steps) parts.push(`**${L("Steps", "Adım")}:** ${steps}`);
  const tier = tierOf(run.modelTier);
  if (tier !== "haiku") parts.push(`**Model:** ${MODEL_LABEL[tier]}`);
  const d = duration(run.durationMs);
  if (d) parts.push(`**${L("Duration", "Süre")}:** ${d}`);
  return parts.join(" | ");
}

/** Full text of the result comment on the PR: title, summary, problems found, steps, cost. */
export interface Recheck {
  target: string;
  page: string;
  ok: boolean;
}

export interface FoundBug {
  id: string;
  check: string;
  target: string;
  page: string;
}

/** Origin of a problem found (from problem memory) and, if new, suspect files */
export interface BugOrigin {
  target: string;
  page: string;
  /** new: first seen on this PR; came_back: was fixed, failing again; known: existed before this PR */
  kind: "new" | "came_back" | "known";
  suspects: { file: string; why: ("name" | "history")[] }[];
}

/** Marker of the false-alarm checkbox in the comment: github/feedback.ts uses it to find the problem. */
export const FALSE_ALARM_MARK = "detectline:fa:";

/** " (Galaxy S24)": title suffix for a run on a phone; empty on desktop. */
const deviceSuffix = (run: Pick<Run, "device">) => {
  const d = RunDevice.safeParse(run.device);
  return d.success && d.data !== "desktop" ? ` (${DEVICE_LABEL[d.data]})` : "";
};

/**
 * Whether the problem was retried in a clean browser (worker/agent/reproduce.ts). An inconclusive
 * retry isn't written: it tells the developer nothing.
 */
export function reproductionLine(r: Run["reproduction"], l: Lang = "en"): string | null {
  if (!r) return null;
  const total =
    r.checks.length + (r.pageProblems.original > 0 ? 1 : 0) + (r.visualFindings?.original ?? 0);
  const again =
    r.checks.filter((c) => c.failedAgain).length +
    (r.pageProblems.seenAgain > 0 ? 1 : 0) +
    (r.visualFindings?.seenAgain ?? 0);
  switch (r.status) {
    case "reproduced":
      return l === "tr"
        ? "🔁 **Doğrulandı:** Detectline adımları temiz bir tarayıcıda tekrarladı ve sorun yine çıktı."
        : "🔁 **Confirmed:** Detectline repeated the steps in a fresh browser and the problem showed up again.";
    case "partial":
      return l === "tr"
        ? `🔁 **Kısmen doğrulandı:** temiz bir tarayıcıda ${total} sorundan ${again} tanesi yine çıktı; diğerleri zamanlamaya ya da veriye bağlı olabilir.`
        : `🔁 **Partly confirmed:** in a fresh browser ${again} of ${total} problems showed up again; the others may depend on timing or data.`;
    case "not_reproduced":
      return l === "tr"
        ? "⚠️ **Tekrar görülmedi:** Detectline adımları temiz bir tarayıcıda tekrarladı ve sorun çıkmadı. Ara sıra olan bir sorun olabilir (zamanlama, yavaş yanıtlar ya da değişen veri)."
        : "⚠️ **Not seen again:** Detectline repeated the steps in a fresh browser and the problem didn't show up. It may be intermittent (timing, slow responses or changing data).";
    default:
      return null;
  }
}

export function renderResultComment(
  run: Run,
  conclusion: Conclusion,
  estimate: number | null,
  rechecks: Recheck[] = [],
  found: FoundBug[] = [],
  /** Checks that failed in this test but have flip-flopped in recent tests (runs/flaky.ts) */
  flaky: { target: string; page: string; passed: number; failed: number }[] = [],
  /** The project's report language (i18n.ts) */
  l: Lang = "en",
  /** Problems previously marked as false alarms that failed again in this test (bug-memory.ts) */
  dismissedAgain: { target: string; page: string; lastReproduced: boolean }[] = [],
  /** Origin of the problems found: new, came back, or existed before (bugOrigins) */
  origins: BugOrigin[] = [],
  /** Number of files changed in the PR: to say so when no suspect is found for a new problem */
  changedFileCount = 0,
): string {
  const L = lang(l);
  const tr = l === "tr";
  const steps = run.steps ?? [];
  const sha = run.headSha ? `\`${run.headSha.slice(0, 7)}\`` : L("this commit", "bu commit");
  const who = run.triggeredBy
    ? L(`, approved by @${run.triggeredBy}`, `, onaylayan @${run.triggeredBy}`)
    : "";
  const lines = [
    `<!-- detectline:run:${run.id} -->`,
    `### Detectline${deviceSuffix(run)}: ${headline(run, conclusion, l)}`,
    "",
    tr
      ? `${sha}, ${clean(run.baseUrl, 200)} adresinde test edildi (${clean(run.flowName, 80)}${who}).`
      : `Tested ${sha} on ${clean(run.baseUrl, 200)} (${clean(run.flowName, 80)}${who}).`,
  ];
  const summary = publicSummary(run, conclusion, l);
  if (summary) lines.push("", `> ${summary}`);
  const repro = conclusion === "failure" ? reproductionLine(run.reproduction, l) : null;
  if (repro) lines.push("", repro);
  if (conclusion === "failure" && origins.length) {
    lines.push("", L("**Where these problems come from:**", "**Bu sorunlar nereden geliyor:**"));
    for (const o of origins) {
      const what = tr
        ? `\`${clean(o.page, 80)}\` sayfasında ${clean(o.target, 80)}`
        : `${clean(o.target, 80)} on \`${clean(o.page, 80)}\``;
      if (o.kind === "new") {
        const files = o.suspects.map((f) => {
          const why = f.why
            .map((w) =>
              w === "name"
                ? L("name matches", "isim eşleşiyor")
                : L(
                    "earlier changes to it broke this page",
                    "önceki değişiklikleri bu sayfayı bozmuştu",
                  ),
            )
            .join(", ");
          return `\`${clean(f.file, 100)}\` (${why})`;
        });
        const cause = files.length
          ? L(
              ` Changed files that may cause it: ${files.join(", ")}.`,
              ` Sebep olabilecek değişen dosyalar: ${files.join(", ")}.`,
            )
          : changedFileCount
            ? L(
                " None of the changed files clearly points to this page.",
                " Değişen dosyaların hiçbiri açıkça bu sayfaya işaret etmiyor.",
              )
            : "";
        lines.push(
          tr
            ? `- 🆕 **Bu PR'da yeni:** ${what}. Önceki testlerde yoktu.${cause}`
            : `- 🆕 **New in this pull request:** ${what}. Not seen in earlier tests.${cause}`,
        );
      } else if (o.kind === "came_back") {
        lines.push(
          tr
            ? `- ↩️ **Geri geldi:** ${what}. Daha önce düzelmişti, yine kalıyor.`
            : `- ↩️ **Came back:** ${what}. It was fixed earlier and fails again.`,
        );
      } else {
        lines.push(
          tr
            ? `- 📌 **Bu PR'dan önce de vardı:** ${what}. Ana kodda ya da başka bir PR'da zaten kalıyordu; muhtemelen bu değişiklikten değil.`
            : `- 📌 **Seen before this pull request:** ${what}. It was already failing on main or in another pull request, so it's probably not caused by this change.`,
        );
      }
    }
  }
  if (conclusion === "failure" && flaky.length) {
    lines.push(
      "",
      L(
        "〰️ **Flaky:** these checks passed and failed on and off in recent tests, so the cause may be timing or changing data rather than this change:",
        "〰️ **Kararsız:** bu kontroller son testlerde bazen geçti bazen kaldı; sebep bu değişiklik değil, zamanlama ya da değişen veri olabilir:",
      ),
      ...flaky.map((f) =>
        tr
          ? `- \`${clean(f.page, 80)}\` sayfasında ${clean(f.target, 80)} (son 30 günde ${f.passed} kez geçti, ${f.failed} kez kaldı)`
          : `- ${clean(f.target, 80)} on \`${clean(f.page, 80)}\` (passed ${f.passed}, failed ${f.failed} in the last 30 days)`,
      ),
    );
  }
  if (steps.length) {
    const count = tr
      ? `${steps.length} adım`
      : `${steps.length} step${steps.length === 1 ? "" : "s"}`;
    lines.push(
      "",
      `<details${conclusion === "success" ? "" : " open"}><summary>${count}</summary>`,
      "",
      stepsTable(steps, run.summary, l, isIncomplete(run)),
      "",
      "</details>",
    );
  }
  if (rechecks.length) {
    // Re-checks of problems found and fixed before
    lines.push(
      "",
      L(
        "**Regression checks** (bugs fixed earlier):",
        "**Regresyon kontrolleri** (daha önce düzelen hatalar):",
      ),
      ...rechecks.map(
        (r) =>
          `- ${r.ok ? L("✅ still fixed", "✅ hâlâ düzgün") : L("❌ came back", "❌ geri geldi")}: ${clean(r.target, 80)} ${L("on", "→")} \`${clean(r.page, 80)}\``,
      ),
    );
  }
  const perf = run.perfWarnings ?? [];
  if (perf.length) {
    // Warning only: doesn't change the test result (runs/perf-compare.ts)
    lines.push(
      "",
      L(
        "**Performance** (compared with earlier tests of the same pages; doesn't change the result):",
        "**Performans** (aynı sayfaların önceki testleriyle karşılaştırma; sonucu değiştirmez):",
      ),
      ...perf.map((w) => `- \`${clean(w.path, 80)}\`: ${clean(w.message, 200)}`),
    );
  }
  const visual = run.visualChanges ?? [];
  if (visual.length && conclusion !== "neutral" && conclusion !== "cancelled") {
    // Info only: pages that look different from the previous passing test (runs/visual.ts)
    lines.push(
      "",
      L(
        "**Visual changes** (compared with the last passing test of each page; doesn't change the result):",
        "**Görsel değişiklikler** (her sayfanın son başarılı testiyle karşılaştırma; sonucu değiştirmez):",
      ),
      ...visual.map((v) =>
        tr
          ? `- \`${clean(v.path, 80)}\`: ekranın yaklaşık %${Math.round(v.changed * 100)}'i farklı görünüyor`
          : `- \`${clean(v.path, 80)}\`: about ${Math.round(v.changed * 100)}% of the screen looks different`,
      ),
    );
  }
  const a11y = run.accessibility ?? [];
  if (a11y.length && conclusion !== "neutral" && conclusion !== "cancelled") {
    // Info only: unlabeled controls don't change the test result
    lines.push(
      "",
      L(
        "**Accessibility** (controls without a name for screen readers; doesn't change the result):",
        "**Erişilebilirlik** (ekran okuyucular için adı olmayan kontroller; sonucu değiştirmez):",
      ),
      ...a11y.map((f) =>
        tr
          ? `- \`${clean(f.path, 80)}\`: adı olmayan ${f.count} ${clean(f.role, 30)}`
          : `- \`${clean(f.path, 80)}\`: ${f.count} ${clean(f.role, 30)}${f.count === 1 ? "" : "s"} without a name`,
      ),
    );
  }
  if (found.length) {
    // If the team marks a finding "not a bug", Detectline doesn't report it again (github/feedback.ts)
    lines.push(
      "",
      L(
        "Not a bug? Tick it and Detectline won't report it again on this repository:",
        "Hata değil mi? İşaretleyin, Detectline bu repoda bir daha bildirmez:",
      ),
      ...found.map((b) => {
        const kind = b.check === "check_amount" ? L("amount", "tutar") : L("text", "metin");
        return `- [ ] ${L("False alarm", "Yanlış alarm")}: ${kind} “${clean(b.target, 80)}” ${L("on", "→")} \`${clean(b.page, 80)}\` <!-- ${FALSE_ALARM_MARK}${b.id} -->`;
      }),
    );
  }
  if (dismissedAgain.length && conclusion === "failure") {
    // The mark stays but isn't hidden: a real problem may have been marked by mistake
    lines.push(
      "",
      L(
        "**Marked as a false alarm earlier, but failed again here:**",
        "**Daha önce yanlış alarm denmişti ama burada yine kaldı:**",
      ),
      ...dismissedAgain.map((b) => {
        const where = tr
          ? `\`${clean(b.page, 80)}\` sayfasında ${clean(b.target, 80)}`
          : `${clean(b.target, 80)} on \`${clean(b.page, 80)}\``;
        const repro = b.lastReproduced
          ? L(" (also failed in the independent re-run)", " (bağımsız tekrar denemesinde de kaldı)")
          : "";
        return `- ${where}${repro}`;
      }),
      L(
        "If one of these is a real bug, undo the false alarm on the project page in Detectline.",
        "Bunlardan biri gerçek bir hataysa Detectline'daki proje sayfasından yanlış alarm işaretini geri alın.",
      ),
    );
  }
  // For runs that found a problem or couldn't finish, the video uploads after the comment; the link
  // goes to the run page (steps, screenshots and the video, if any, are there)
  if (conclusion !== "success" && conclusion !== "cancelled") {
    const url = `${env.webOrigin}/dashboard/runs/${run.id}`;
    lines.push(
      "",
      tr
        ? `Ekran kaydını izlemek ve başarısız her adımın ekran görüntüsünü görmek için [testi Detectline'da açın](${url}).`
        : `[Open this run in Detectline](${url}) to watch the screen recording and see screenshots of each failed step.`,
    );
    // Playwright test that reproduces the problem on the developer's machine (finished runs only)
    if (run.status === "failed" && run.steps?.length) {
      const repro = `${env.webOrigin}/api/runs/${run.id}/repro.spec.ts`;
      lines.push(
        "",
        tr
          ? `Yerelde tekrarlayın: [Playwright testini indirin](${repro}) ve \`npx playwright test\` ile çalıştırın. Hata düzelene kadar aynı kontrolde kalır.`
          : `Reproduce locally: [download the Playwright test](${repro}) and run it with \`npx playwright test\`. It fails at the same check until the bug is fixed.`,
      );
    }
  }
  const cost = costLine(run, l);
  if (cost) lines.push("", cost);
  return lines.join("\n");
}

// GitHub's check text limit is 65535 characters; stay under it together with the comment
const CHECK_TEXT_MAX = 65_000;
const AGENT_STEPS_MAX = 60;

/**
 * A section for coding agents on a run that found a problem (appended to the check text).
 * Agents like Claude Ship's PR Steward read the broken check and try to fix it: they do better
 * with a plain list and a runnable test than with a table written for people.
 * Secret values (password, card, OTP) are already masked in the steps and read from env in the test.
 * room: the most characters the section may use; the Playwright test is skipped if it doesn't fit.
 */
export function agentSection(run: Run, room = CHECK_TEXT_MAX): string | null {
  const steps = [...(run.steps ?? [])].sort((a, b) => a.index - b.index);
  if (run.status !== "failed" || !steps.length) return null;
  const device = RunDevice.safeParse(run.device);
  const deviceName = device.success ? device.data : "desktop";
  const failed = steps.filter((s) => !s.ok && s.action !== "error");
  // Step numbers match the "Step N" comments in the Playwright test (the step's own index)
  const pageOf = (s: StepResult) =>
    s.page && s.action !== "goto" ? ` on \`${clean(s.page, 120)}\`` : "";
  const lines = [
    "## For coding agents",
    "",
    "Detectline tested the running preview in a real browser, not the source code. Use this to find and fix the cause, then push: Detectline tests the new preview again.",
    "",
    `- Preview: ${clean(run.baseUrl, 200)}`,
    `- Device: ${deviceName === "desktop" ? "desktop (1280x800)" : DEVICE_LABEL[deviceName]}`,
    ...(run.headSha ? [`- Commit: ${run.headSha}`] : []),
    ...(run.summary ? [`- Detectline's summary: ${clean(run.summary, 600)}`] : []),
    "",
    "### Failed checks",
    ...(failed.length
      ? failed.map(
          (s) =>
            `- Step ${s.index}${pageOf(s)}: ${describeStep(s)}. Result: ${stepError(s.detail)}`,
        )
      : ["- No single step failed; see the summary above."]),
    "",
    "### Steps, in order",
    ...steps
      .slice(0, AGENT_STEPS_MAX)
      .map((s) => `- Step ${s.index}: ${s.ok ? "" : "FAILED: "}${describeStep(s)}${pageOf(s)}`),
    ...(steps.length > AGENT_STEPS_MAX
      ? [`…and ${steps.length - AGENT_STEPS_MAX} more steps`]
      : []),
  ];
  const spec = buildReproSpec({
    runId: run.id,
    baseUrl: run.baseUrl,
    flowName: run.flowName,
    status: run.status,
    steps,
    summary: run.summary,
    device: deviceName,
    prNumber: run.prNumber,
  });
  const cmd = `BASE_URL=http://localhost:3000 npx playwright test ${spec.filename}`;
  const specBlock = [
    "",
    "### Reproduce",
    "",
    `Save this as \`${spec.filename}\` and run \`${cmd}\` against your local app (without BASE_URL it uses the preview). It fails at the same check until the bug is fixed.`,
    "",
    "`````ts",
    spec.content.replace(/`{5,}/g, "````"),
    "`````",
  ];
  const head = lines.join("\n");
  const withSpec = [head, ...specBlock].join("\n");
  if (withSpec.length <= room) return withSpec;
  const note = `\n\nThe Playwright test is too long to include here. Download it from ${env.webOrigin}/dashboard/runs/${run.id}.`;
  return head.length + note.length <= room ? head + note : null;
}

/** Checks that failed in this test and are flaky in the project. */
async function flakyOfRun(run: Run) {
  if (!run.repoId) return [];
  const failed = new Set(
    finalChecks(run.steps ?? [])
      .filter((c) => !c.ok)
      .map((c) => checkKey(run.device, c.check, c.target, c.page)),
  );
  if (!failed.size) return [];
  return (await projectFlaky(run.repoId)).filter((f) => failed.has(f.key));
}

/** Reads a run from GitHub; null if it isn't a GitHub run or the App is off. */
async function loadRun(runId: string) {
  const [run] = await db.select().from(runs).where(eq(runs.id, runId));
  if (!run || !githubApp || !run.installationId || !run.repoFullName) return null;
  return run;
}

// On short runs, if "finished" reaches GitHub before "started", the check stays in_progress.
// So the finish report waits for the same run's start report.
const startedReports = new Map<string, Promise<void>>();

/** Run started: check in_progress. */
export function reportRunStarted(runId: string): Promise<void> {
  const p = doReportRunStarted(runId).finally(() => startedReports.delete(runId));
  startedReports.set(runId, p);
  return p;
}

async function doReportRunStarted(runId: string): Promise<void> {
  const run = await loadRun(runId);
  if (!run?.checkRunId) return;
  const gh = await installationOctokit(run.installationId!);
  const { owner, repo } = splitRepo(run.repoFullName!);
  await gh.request("PATCH /repos/{owner}/{repo}/check-runs/{check_run_id}", {
    owner,
    repo,
    check_run_id: run.checkRunId,
    status: "in_progress",
    started_at: (run.startedAt ?? new Date()).toISOString(),
    output: { title: "Running", summary: `Testing ${run.baseUrl}` },
  });
}

/**
 * Sorts the problems found by problem memory: first seen on this PR (new, with suspect files),
 * fixed and back again, and failing before this PR too. A problem already listed as "came back"
 * under regression checks isn't repeated here.
 */
export async function bugOrigins(
  run: Pick<typeof runs.$inferSelect, "repoId" | "prNumber" | "changedFiles" | "steps">,
  found: Pick<KnownBugRow, "target" | "page" | "prNumber" | "inMain" | "regressions">[],
  rechecks: Recheck[] = [],
): Promise<BugOrigin[]> {
  const rechecked = new Set(rechecks.filter((r) => !r.ok).map((r) => `${r.page}|${r.target}`));
  const classified = found
    .filter((b) => !rechecked.has(`${b.page}|${b.target}`))
    .map((b) => ({
      target: b.target,
      page: b.page,
      kind: (b.regressions > 0
        ? "came_back"
        : !b.inMain && b.prNumber === run.prNumber
          ? "new"
          : "known") as BugOrigin["kind"],
    }));
  const fresh = classified.filter((b) => b.kind === "new");
  const suspects = await suspectsOfRun(run, fresh);
  return classified.map((b) => ({
    ...b,
    suspects: (suspects.get(`${b.page}|${b.target}`) ?? []).map(({ file, why }) => ({ file, why })),
  }));
}

/** The check text: the result comment (without title) and, for a run that found a problem, the agent section. */
export function checkText(run: Run, body: string): string {
  const human = body.split("\n").slice(2).join("\n");
  const agents = agentSection(run, CHECK_TEXT_MAX - human.length - 2);
  return (agents ? `${human}\n\n${agents}` : human).slice(0, CHECK_TEXT_MAX);
}

/** Run finished: the check completes and a result comment goes to the PR. */
export async function reportRunFinished(
  runId: string,
  opts: { timedOut?: boolean } = {},
): Promise<void> {
  await startedReports.get(runId)?.catch(() => {});
  const run = await loadRun(runId);
  if (!run) return;
  const gh = await installationOctokit(run.installationId!);
  const { owner, repo } = splitRepo(run.repoFullName!);
  const conclusion = conclusionFor(run, opts.timedOut ?? false);
  const [approval] = await db
    .select({ estimateUsd: approvals.estimateUsd })
    .from(approvals)
    .where(eq(approvals.runId, run.id));
  // The phone run isn't tied to an approval: its own held amount is the estimate
  const estimate = approval?.estimateUsd ?? run.reservedUsd ?? null;
  const rechecks = await rechecksOf(run.steps ?? []).catch(() => []);
  const found = conclusion === "failure" ? await openBugsOfRun(run.id).catch(() => []) : [];
  const dismissedAgain =
    conclusion === "failure" ? await dismissedFailingInRun(run.id).catch(() => []) : [];
  const flaky = conclusion === "failure" ? await flakyOfRun(run).catch(() => []) : [];
  const origins =
    conclusion === "failure" ? await bugOrigins(run, found, rechecks).catch(() => []) : [];
  const l = await reportLanguageOf(run.repoId).catch(() => "en" as const);
  const body = renderResultComment(
    run,
    conclusion,
    estimate,
    rechecks,
    found,
    flaky,
    l,
    dismissedAgain,
    origins,
    run.changedFiles?.length ?? 0,
  );

  if (run.checkRunId) {
    const steps = run.steps ?? [];
    const failed = steps.filter((s) => !s.ok).length;
    await gh.request("PATCH /repos/{owner}/{repo}/check-runs/{check_run_id}", {
      owner,
      repo,
      check_run_id: run.checkRunId,
      status: "completed",
      conclusion,
      completed_at: (run.finishedAt ?? new Date()).toISOString(),
      output: {
        title:
          headline(run, conclusion, l).replace(/^\S+\s/, "") +
          (steps.length
            ? l === "tr"
              ? ` (${steps.length} adım${failed ? `, ${failed} başarısız` : ""})`
              : ` (${steps.length} steps${failed ? `, ${failed} failed` : ""})`
            : ""),
        summary: publicSummary(run, conclusion, l) || (l === "tr" ? "Özet yok." : "No summary."),
        text: checkText(run, body),
      },
    });
  }

  if (run.prNumber) {
    await gh.request("POST /repos/{owner}/{repo}/issues/{issue_number}/comments", {
      owner,
      repo,
      issue_number: run.prNumber,
      body,
    });
  }

  // Slack / email: after the GitHub report; its errors don't affect the comment
  await notifyRunFinished(
    run,
    conclusion,
    run.summary ? run.summary.replace(/\s+/g, " ").slice(0, 600) : null,
    found.map((b) => ({ target: b.target, page: b.page })),
    (channel, err) => console.error(`[notify] couldn't send ${channel} notification`, err),
  ).catch((err: unknown) => console.error("[notify] notification failed", err));
}

/** Reports in the background without holding the request; errors are logged. */
export function reportInBackground(
  log: FastifyBaseLogger,
  what: string,
  task: () => Promise<void>,
): void {
  trackBackground(task()).catch((err: unknown) =>
    log.error({ err }, `GitHub report failed: ${what}`),
  );
}
