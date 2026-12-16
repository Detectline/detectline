import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { AutoRefresh } from "@/components/app/AutoRefresh";
import { CreateIssue } from "@/components/app/CreateIssue";
import { RunCost } from "@/components/app/RunCost";
import type { RunDetail } from "@/lib/account-format";
import {
  ISSUE_KIND,
  RESULT,
  deviceLabel,
  duration,
  modelLabel,
  getRunDetail,
  costUsd,
  when,
} from "@/lib/account-data";

export const metadata: Metadata = { title: "Test run · Detectline" };

const fmtBytes = (b: number) =>
  b >= 1024 * 1024 ? `${(b / 1024 / 1024).toFixed(1)} MB` : `${Math.round(b / 1024)} KB`;

export default async function RunPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const run = await getRunDetail(id);
  if (!run) notFound();

  const title =
    run.repoFullName && run.prNumber ? `${run.repoFullName} #${run.prNumber}` : run.flowName;
  const live = run.status === "running" || run.status === "queued";
  const shot = (file: string) => `/api/runs/${run.id}/screenshots/${file}`;

  return (
    <>
      {live && <AutoRefresh />}
      <Link href="/dashboard/runs" className="backlink">
        ← Test runs
      </Link>
      <header className="page__head page__head--run">
        <div>
          <h1>{title}</h1>
          <p className="runmeta">
            <span className={`badge badge--${RESULT[run.status].tone}`}>
              {RESULT[run.status].label}
            </span>
            {run.headSha && <code>{run.headSha.slice(0, 7)}</code>}
            {deviceLabel(run.device) && <span>On a {deviceLabel(run.device)} phone</span>}
            {modelLabel(run.modelTier) && <span>{modelLabel(run.modelTier)}</span>}
            <span>{when(run.createdAt)}</span>
            {run.triggeredBy && <span>Approved by {run.triggeredBy}</span>}
          </p>
        </div>
        <div className="card__actions card__actions--inline">
          {run.repoFullName && run.prNumber && (
            <a
              href={`https://github.com/${run.repoFullName}/pull/${run.prNumber}`}
              className="btn btn--glass btn--small"
            >
              Pull request
            </a>
          )}
          <a href={run.baseUrl} className="btn btn--glass btn--small" rel="noopener noreferrer">
            Preview
          </a>
          {run.previousRunId && (
            <Link
              href={`/dashboard/runs/compare?a=${run.previousRunId}&b=${run.id}`}
              className="btn btn--glass btn--small"
            >
              Compare with previous
            </Link>
          )}
        </div>
      </header>

      <section className="tiles tiles--3">
        <div className="tile">
          <span className="tile__label">Duration</span>
          <span className="tile__value">{live ? "Running" : duration(run.durationMs)}</span>
        </div>
        <div className="tile">
          <span className="tile__label">Steps</span>
          <span className="tile__value">{run.steps.length}</span>
          <span className="tile__sub">{run.flowName}</span>
        </div>
        <div className="tile">
          <span className="tile__label">API cost</span>
          <span className="tile__value">
            {run.costUsd !== null
              ? costUsd(run.costUsd)
              : run.estimateUsd !== null
                ? `~${costUsd(run.estimateUsd)}`
                : "–"}
          </span>
          <span className="tile__sub">On your Anthropic key</span>
        </div>
      </section>

      {run.live && (
        <p className="notice notice--live">
          <span className="live-dot" aria-hidden /> Step {run.live.index} · {run.live.label}
        </p>
      )}

      {run.contentPurgedAt && (
        <p className="notice notice--warn" role="status">
          The details of this test (steps, screenshots and summary) were deleted on{" "}
          {new Date(run.contentPurgedAt).toLocaleDateString("en", {
            month: "short",
            day: "numeric",
            year: "numeric",
          })}{" "}
          because of the team&apos;s data retention setting. The result and the cost are kept.
        </p>
      )}

      {run.summary && (
        <section className="card">
          <h2>Summary</h2>
          <p className="summary">{run.summary}</p>
          {reproductionText(run.reproduction) && (
            <p className="card__note">{reproductionText(run.reproduction)}</p>
          )}
        </section>
      )}

      <RunCost run={run} />

      {run.visualChanges && run.visualChanges.length > 0 && (
        <section className="card">
          <div className="card__head">
            <h2>Visual changes</h2>
            <span className="muted">Doesn&apos;t change the result</span>
          </div>
          <p className="card__note card__note--top">
            These pages look noticeably different from the last passing test of the same page. Check
            they changed on purpose. Sensitive fields are blacked out.
          </p>
          {run.visualChanges.map((v) => (
            <div key={v.path} className="visual">
              <p className="visual__title">
                <code>{v.path}</code> · about {Math.round(v.changed * 100)}% of the screen
              </p>
              <div className="visual__pair">
                <figure>
                  <a
                    href={`/api/runs/${v.baselineRunId}/screenshots/${v.baselineKey}`}
                    target="_blank"
                    rel="noreferrer"
                  >
                    {/* eslint-disable-next-line @next/next/no-img-element -- run screenshot served by the api */}
                    <img
                      src={`/api/runs/${v.baselineRunId}/screenshots/${v.baselineKey}`}
                      alt={`${v.path} before`}
                      loading="lazy"
                    />
                  </a>
                  <figcaption>
                    Before ·{" "}
                    <Link href={`/dashboard/runs/${v.baselineRunId}`}>
                      {new Date(v.baselineAt).toLocaleDateString("en", {
                        month: "short",
                        day: "numeric",
                      })}
                    </Link>
                  </figcaption>
                </figure>
                <figure>
                  <a href={shot(v.key)} target="_blank" rel="noreferrer">
                    {/* eslint-disable-next-line @next/next/no-img-element -- run screenshot served by the api */}
                    <img src={shot(v.key)} alt={`${v.path} in this test`} loading="lazy" />
                  </a>
                  <figcaption>This test</figcaption>
                </figure>
              </div>
            </div>
          ))}
        </section>
      )}

      {run.accessibility && run.accessibility.length > 0 && (
        <section className="card">
          <div className="card__head">
            <h2>Accessibility</h2>
            <span className="muted">Doesn&apos;t change the result</span>
          </div>
          <p className="card__note card__note--top">
            Controls without a name: screen readers announce only &quot;button&quot; or
            &quot;link&quot;, so their users can&apos;t tell what these do. Add visible text or an
            aria-label.
          </p>
          <ul className="perf__warnings">
            {run.accessibility.map((f, i) => (
              <li key={i}>
                <code>{f.path}</code>: {f.count} {f.role}
                {f.count === 1 ? "" : "s"} without a name
              </li>
            ))}
          </ul>
        </section>
      )}

      {run.performance && run.performance.length > 0 && (
        <section className="card">
          <div className="card__head">
            <h2>Page performance</h2>
            <span className="muted">First load of each page the test visited</span>
          </div>
          {run.perfWarnings && run.perfWarnings.length > 0 && (
            <ul className="perf__warnings">
              {run.perfWarnings.map((w, i) => (
                <li key={i}>
                  <code>{w.path}</code>: {w.message}
                </li>
              ))}
            </ul>
          )}
          <div className="scroll">
            <table className="dtable">
              <thead>
                <tr>
                  <th>Page</th>
                  <th className="num">Weight</th>
                  <th className="num">Requests</th>
                  <th className="num">Main content</th>
                  <th className="num">Layout shift</th>
                  <th className="num">Blocked</th>
                </tr>
              </thead>
              <tbody>
                {run.performance.map((p) => (
                  <tr key={p.path}>
                    <td>
                      <code>{p.path}</code>
                    </td>
                    <td className="num">{fmtBytes(p.bytes.total)}</td>
                    <td className="num">{p.requests}</td>
                    <td className="num">
                      {p.lcpMs != null ? `${(p.lcpMs / 1000).toFixed(1)} s` : "–"}
                    </td>
                    <td className="num">{p.cls != null ? p.cls.toFixed(2) : "–"}</td>
                    <td className="num">{p.tbtMs != null ? `${Math.round(p.tbtMs)} ms` : "–"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="card__note">
            Warnings compare each page with earlier tests of the same page on other pull requests.
            They don&apos;t change the test result. Load times vary between runs; page weight is the
            most reliable number.
          </p>
        </section>
      )}

      {run.status === "failed" && (
        <section className="card">
          <h2>Report the bug</h2>
          <CreateIssue
            runId={run.id}
            tracker={run.issueTracker ?? null}
            issue={run.issue ?? null}
          />
        </section>
      )}

      {(run.status === "passed" || run.status === "failed") && run.steps.length > 0 && (
        <section className="card">
          <div className="card__head">
            <h2>Reproduce locally</h2>
            <a
              href={`/api/runs/${run.id}/repro.spec.ts`}
              className="btn btn--dark btn--small"
              download
            >
              Download Playwright test
            </a>
          </div>
          <p className="card__note card__note--top">
            {run.status === "failed"
              ? "The test repeats what Detectline did and fails at the same check until the bug is fixed."
              : "The test repeats what Detectline did. Every check passed, so you can keep it as a regression test."}{" "}
            Run it with <code>npx playwright test</code>; set <code>BASE_URL</code> to run it
            against your local app instead of the preview. Passwords, card numbers and codes
            aren&apos;t in the file: the file lists the environment variables to set for them.
          </p>
        </section>
      )}

      {run.hasVideo && (
        <section className="card">
          <h2>Recording</h2>
          <video
            className="run-video"
            src={`/api/runs/${run.id}/video`}
            controls
            preload="metadata"
            playsInline
          />
          <p className="card__note">
            Password, card and code fields are blacked out. Recordings are kept for 14 days.
          </p>
        </section>
      )}

      {run.issues.length > 0 && (
        <section className="card">
          <h2>Bugs found</h2>
          <ul className="issues">
            {run.issues.map((i, n) => (
              <li key={n}>
                <div className="issues__item">
                  <span className={`issues__kind issues__kind--${i.kind}`}>
                    {ISSUE_KIND[i.kind]}
                  </span>
                  <span className="issues__title">{i.title}</span>
                  <span className="issues__meta">{i.where}</span>
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section className="card">
        <h2>Steps</h2>
        {run.steps.length ? (
          <div className="table-wrap">
            <table className="dtable steps-table">
              <thead>
                <tr>
                  <th scope="col">#</th>
                  <th scope="col">Step</th>
                  <th scope="col">Result</th>
                  <th scope="col" className="num">
                    Time
                  </th>
                </tr>
              </thead>
              <tbody>
                {run.steps.map((s) => (
                  <tr key={s.index} className={s.ok ? undefined : "is-failed"}>
                    <td className="muted">{s.index}</td>
                    <td>
                      <span className={`stepmark stepmark--${s.ok ? "ok" : "fail"}`} aria-hidden>
                        {s.ok ? "✓" : "✕"}
                      </span>
                      {s.label}
                    </td>
                    <td>
                      {s.detail && <span className="stepdetail">{s.detail}</span>}
                      {s.screenshot && (
                        <a href={shot(s.screenshot)} target="_blank" rel="noopener noreferrer">
                          {/* eslint-disable-next-line @next/next/no-img-element */}
                          <img
                            src={shot(s.screenshot)}
                            alt={`Screenshot at step ${s.index}`}
                            className="stepshot"
                            loading="lazy"
                          />
                        </a>
                      )}
                    </td>
                    <td className="num muted">
                      {s.durationMs !== null ? duration(s.durationMs) : ""}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="card__note">The test hasn&apos;t taken any steps yet.</p>
        )}
        <p className="card__note">
          Detectline tests the running preview the way a user would. It doesn&apos;t read your code,
          so results point to the page and the step, not to a line of code.
        </p>
      </section>
    </>
  );
}

/** Result of retrying the problem in a clean browser; hidden when no verdict was reached. */
function reproductionText(r: RunDetail["reproduction"]): string | null {
  switch (r?.status) {
    case "reproduced":
      return "Confirmed: Detectline repeated the steps in a fresh browser and the problem showed up again.";
    case "partial":
      return "Partly confirmed: in a fresh browser only some of the problems showed up again. The others may depend on timing or data.";
    case "not_reproduced":
      return "Not seen again: in a fresh browser the problem didn't show up. It may be intermittent (timing, slow responses or changing data).";
    default:
      return null;
  }
}
