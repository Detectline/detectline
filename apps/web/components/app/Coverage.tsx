"use client";

/**
 * Coverage map: how many tests saw each page in the last 30 days, how many amount/text checks ran
 * and whether there are open problems. Pages that need attention (never checked, not tested for a
 * long time) come first. Below, flows the agent suggests: copy one as an "@detectline ..." comment
 * and run it on a PR.
 */
import { useState } from "react";
import { when, type CoverageView } from "@/lib/account-format";

export function Coverage({ coverage }: { coverage: CoverageView }) {
  const [copied, setCopied] = useState<string | null>(null);

  async function copy(id: string, text: string) {
    try {
      await navigator.clipboard.writeText(`@detectline ${text}`);
      setCopied(id);
      setTimeout(() => setCopied(null), 2000);
    } catch {
      setCopied(null);
    }
  }

  return (
    <section className="card notes">
      <p className="card__note card__note--top">
        How often each page was tested in the last {coverage.windowDays} days. Pages with no checks
        or no recent tests are listed first.
      </p>
      {coverage.pages.length === 0 ? (
        <p className="card__note">No pages yet. Coverage appears after the first tests.</p>
      ) : (
        <div className="table-wrap">
          <table className="dtable">
            <thead>
              <tr>
                <th scope="col">Page</th>
                <th scope="col" className="num">
                  Tests
                </th>
                <th scope="col" className="num">
                  Checks
                </th>
                <th scope="col" className="num">
                  Open bugs
                </th>
                <th scope="col">Last tested</th>
              </tr>
            </thead>
            <tbody>
              {coverage.pages.map((p) => (
                <tr key={p.path}>
                  <td>
                    <code>{p.path}</code> {p.title && <span className="muted">· {p.title}</span>}{" "}
                    {p.stale ? (
                      <span className="badge badge--muted">Not tested recently</span>
                    ) : p.checks === 0 ? (
                      <span className="badge badge--muted">Visited, never checked</span>
                    ) : null}
                  </td>
                  <td className="num">{p.tests}</td>
                  <td className="num">{p.checks}</td>
                  <td className="num">{p.openBugs || <span className="muted">0</span>}</td>
                  <td className="muted nowrap">{when(p.lastTestedAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {coverage.suggestedFlows.length > 0 && (
        <>
          <h3 className="coverage__h3">Suggested flows</h3>
          <p className="card__note card__note--top">
            Journeys the agent noticed but didn&apos;t test on their own. Copy one and paste it as a
            comment on a pull request to test it there.
          </p>
          <ul className="notes__list">
            {coverage.suggestedFlows.map((f) => (
              <li key={f.id} className="note">
                <div className="note__body">
                  <span className="note__text">{f.text}</span>
                </div>
                <div className="note__actions">
                  <button
                    type="button"
                    className="btn btn--glass btn--small"
                    onClick={() => void copy(f.id, f.text)}
                  >
                    {copied === f.id ? "Copied" : "Copy as @detectline comment"}
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
