import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import type { CheckDiffView, RunDetail } from "@/lib/account-format";
import { RESULT, deviceLabel, getRunCompare, when } from "@/lib/account-data";

export const metadata: Metadata = { title: "Compare tests · Detectline" };

const CHANGE: Record<CheckDiffView["change"], { label: string; tone: string }> = {
  broke: { label: "Now fails", tone: "fail" },
  fixed: { label: "Now passes", tone: "pass" },
  new: { label: "Only in the newer test", tone: "muted" },
  gone: { label: "Only in the older test", tone: "muted" },
  same: { label: "Same", tone: "muted" },
};

const CHECK_LABEL: Record<string, string> = {
  check_amount: "Amount",
  assert_text: "Text",
  assert_text_absent: "Text should be gone",
};

function Outcome({ o }: { o: CheckDiffView["before"] }) {
  if (!o) return <span className="muted">Not checked</span>;
  return o.ok ? (
    <span className="badge badge--pass">Passed</span>
  ) : (
    <span title={o.detail}>
      <span className="badge badge--fail">Failed</span>{" "}
      <span className="muted compare__detail">{o.detail}</span>
    </span>
  );
}

function RunHead({ run, label }: { run: RunDetail; label: string }) {
  return (
    <div className="card compare__head">
      <span className="muted">{label}</span>
      <h2>
        <Link href={`/dashboard/runs/${run.id}`}>
          {run.repoFullName && run.prNumber ? `${run.repoFullName} #${run.prNumber}` : run.flowName}
        </Link>
      </h2>
      <p className="runmeta">
        <span className={`badge badge--${RESULT[run.status].tone}`}>
          {RESULT[run.status].label}
        </span>
        {run.headSha && <code>{run.headSha.slice(0, 7)}</code>}
        {deviceLabel(run.device) && <span>{deviceLabel(run.device)}</span>}
        <span>{when(run.createdAt)}</span>
      </p>
      {run.summary && <p className="card__note">{run.summary}</p>}
    </div>
  );
}

function Steps({ run }: { run: RunDetail }) {
  const shot = (file: string) => `/api/runs/${run.id}/screenshots/${file}`;
  if (run.contentPurgedAt)
    return <p className="card__note">The details of this test were deleted (data retention).</p>;
  return (
    <ol className="compare__steps">
      {run.steps.map((s) => (
        <li key={s.index} className={s.ok ? "" : "compare__step--fail"}>
          <span aria-hidden>{s.ok ? "✓" : "✗"}</span> {s.label}
          {s.detail && <span className="muted compare__detail"> {s.detail}</span>}
          {s.screenshot && (
            <a href={shot(s.screenshot)} target="_blank" rel="noreferrer">
              {/* eslint-disable-next-line @next/next/no-img-element -- run screenshot served by the api */}
              <img src={shot(s.screenshot)} alt={`Step ${s.index}`} loading="lazy" />
            </a>
          )}
        </li>
      ))}
    </ol>
  );
}

/** Shows two tests side by side: a is the earlier, b the later (/dashboard/runs/compare?a=…&b=…). */
export default async function ComparePage({
  searchParams,
}: {
  searchParams: Promise<{ a?: string; b?: string }>;
}) {
  const { a, b } = await searchParams;
  if (!a || !b) notFound();
  const data = await getRunCompare(a, b);
  if (!data) notFound();
  const changed = data.checks.filter((c) => c.change !== "same");
  const same = data.checks.filter((c) => c.change === "same");

  const table = (rows: CheckDiffView[]) => (
    <div className="table-wrap">
      <table className="dtable">
        <thead>
          <tr>
            <th scope="col">Check</th>
            <th scope="col">Page</th>
            <th scope="col">Older test</th>
            <th scope="col">Newer test</th>
            <th scope="col">Change</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((c) => (
            <tr key={`${c.check}|${c.target}|${c.page}`}>
              <td>
                <span className="muted">{CHECK_LABEL[c.check] ?? c.check}:</span> {c.target}
              </td>
              <td>
                <code>{c.page}</code>
              </td>
              <td>
                <Outcome o={c.before} />
              </td>
              <td>
                <Outcome o={c.after} />
              </td>
              <td>
                <span className={`badge badge--${CHANGE[c.change].tone}`}>
                  {CHANGE[c.change].label}
                </span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );

  return (
    <>
      <Link href={`/dashboard/runs/${data.b.id}`} className="backlink">
        ← This test
      </Link>
      <header className="page__head">
        <div>
          <h1>Compare tests</h1>
          <p>What changed between two tests of {data.b.flowName}.</p>
        </div>
      </header>
      <div className="compare">
        <RunHead run={data.a} label="Older test" />
        <RunHead run={data.b} label="Newer test" />
      </div>

      <section className="card">
        <h2>Checks</h2>
        {data.checks.length === 0 ? (
          <p className="card__note">Neither test made an amount or text check.</p>
        ) : changed.length === 0 ? (
          <p className="card__note card__note--top">Every check had the same result in both.</p>
        ) : (
          table(changed)
        )}
        {same.length > 0 && changed.length > 0 && (
          <details className="compare__same">
            <summary>
              {same.length} check{same.length === 1 ? "" : "s"} with the same result
            </summary>
            {table(same)}
          </details>
        )}
        {same.length > 0 && changed.length === 0 && table(same)}
      </section>

      <section className="card">
        <h2>Steps</h2>
        <div className="compare">
          <div>
            <h3 className="compare__label">Older test</h3>
            <Steps run={data.a} />
          </div>
          <div>
            <h3 className="compare__label">Newer test</h3>
            <Steps run={data.b} />
          </div>
        </div>
      </section>
    </>
  );
}
