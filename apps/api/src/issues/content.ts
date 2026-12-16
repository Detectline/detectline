/**
 * Title and body of the issue opened from a run that found a problem (GitHub Issues, Linear, Jira).
 * Pure functions: no database or network.
 *
 * The body is an English bug report for the team's developers: what was wrong, where, and how to
 * reproduce it. Text from the page and the model is collapsed to one line and shortened with
 * clean(); values like passwords, cards and codes are already masked in the steps.
 */
import { DEVICE_LABEL, RunDevice, type StepResult } from "@detectline/shared";
import { clean, describeStep } from "../github/run-report";

export interface IssueRun {
  id: string;
  status: string;
  summary: string | null;
  baseUrl: string;
  flowName: string;
  repoFullName: string | null;
  prNumber: number | null;
  headSha: string | null;
  device: string;
  steps: StepResult[] | null;
}

export interface IssueContent {
  title: string;
  /** Markdown for GitHub and Linear */
  markdown: string;
  /** Plain text for Jira (Jira's own format isn't Markdown) */
  plain: string;
}

const CHECKS = new Set(["assert_text", "check_amount"]);
const MAX_FAILED = 10;

/** Failed checks: once if the same check repeated. */
function failedChecks(
  steps: StepResult[],
): { what: string; result: string; page: string | null }[] {
  const seen = new Set<string>();
  const out = [];
  for (const s of steps) {
    if (s.ok || !CHECKS.has(s.action)) continue;
    const what = describeStep(s);
    if (seen.has(what)) continue;
    seen.add(what);
    out.push({
      what,
      result: clean(s.detail.replace(/^(?:Hata|Error):\s*/, ""), 300),
      page: s.page ? clean(s.page, 120) : null,
    });
  }
  return out.slice(0, MAX_FAILED);
}

/** Title: the summary's first sentence; otherwise the first failed check. */
function titleOf(run: IssueRun, failed: ReturnType<typeof failedChecks>): string {
  const first = run.summary?.split(/(?<=[.!?])\s/)[0];
  const text = first
    ? clean(first, 110)
    : failed[0]
      ? `${failed[0].what}${failed[0].page ? ` on ${failed[0].page}` : ""}`
      : `${clean(run.flowName, 80)} failed`;
  return clean(`Detectline: ${text}`.replace(/\.$/, ""), 140);
}

export function issueContent(run: IssueRun, webOrigin: string): IssueContent {
  const steps = [...(run.steps ?? [])].sort((a, b) => a.index - b.index);
  const failed = failedChecks(steps);
  const d = RunDevice.safeParse(run.device);
  const device = d.success && d.data !== "desktop" ? DEVICE_LABEL[d.data] : "Desktop";
  const runUrl = `${webOrigin}/dashboard/runs/${run.id}`;
  const prUrl =
    run.repoFullName && run.prNumber
      ? `https://github.com/${run.repoFullName}/pull/${run.prNumber}`
      : null;
  const summary = run.summary ? clean(run.summary, 1000) : null;
  const where = [
    `Preview: ${clean(run.baseUrl, 200)}`,
    `Device: ${device}`,
    ...(prUrl ? [`Pull request: ${prUrl}`] : []),
    ...(run.headSha ? [`Commit: ${run.headSha.slice(0, 7)}`] : []),
  ];
  const steps20 = steps
    .filter((s) => s.action !== "finish" && s.action !== "look")
    .slice(0, 20)
    .map((s) => `${s.ok ? "" : "FAILED: "}${describeStep(s)}`);

  const md = [
    ...(summary ? [summary, ""] : []),
    ...where.map((w) => `- ${w}`),
    "",
    ...(failed.length
      ? [
          "**What failed**",
          ...failed.map((f) => `- ${f.what}${f.page ? ` on \`${f.page}\`` : ""}: ${f.result}`),
          "",
        ]
      : []),
    "**Steps**",
    ...steps20.map((s, i) => `${i + 1}. ${s}`),
    "",
    `[Open the test in Detectline](${runUrl}) for screenshots, the screen recording and a Playwright test that reproduces the bug.`,
  ].join("\n");

  const plain = [
    ...(summary ? [summary, ""] : []),
    ...where,
    "",
    ...(failed.length
      ? [
          "What failed:",
          ...failed.map((f) => `- ${f.what}${f.page ? ` on ${f.page}` : ""}: ${f.result}`),
          "",
        ]
      : []),
    "Steps:",
    ...steps20.map((s, i) => `${i + 1}. ${s}`),
    "",
    `Open the test in Detectline for screenshots, the screen recording and a Playwright test that reproduces the bug: ${runUrl}`,
  ].join("\n");

  return { title: titleOf(run, failed), markdown: md, plain };
}
