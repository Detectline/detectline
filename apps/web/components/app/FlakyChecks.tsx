/**
 * Flaky checks on the project page (api: runs/flaky.ts): checks on the same page that both passed
 * and failed in the last 30 days and whose result changed at least twice.
 */
import Link from "next/link";
import { DEVICE_LABEL, RunDevice } from "@detectline/shared";
import type { FlakyCheckView } from "@/lib/account-format";

const CHECK_LABEL: Record<string, string> = {
  check_amount: "Amount",
  assert_text: "Text",
  assert_text_absent: "Text should be gone",
};

export function FlakyChecks({ flaky }: { flaky: FlakyCheckView[] }) {
  return (
    <section className="card">
      <div className="card__head">
        <h2>Flaky checks</h2>
        <span className={`badge badge--${flaky.length ? "fail" : "pass"}`}>
          {flaky.length ? `${flaky.length} flaky` : "None"}
        </span>
      </div>
      <p className="card__note card__note--top">
        Checks that passed and failed on and off in the last 30 days on the same page. They usually
        depend on timing or changing data, not on the change being tested. Making the page or the
        test data stable makes Detectline&apos;s answers more reliable.
      </p>
      {flaky.length > 0 && (
        <div className="table-wrap">
          <table className="dtable">
            <thead>
              <tr>
                <th scope="col">Check</th>
                <th scope="col">Page</th>
                <th scope="col" className="num">
                  Passed
                </th>
                <th scope="col" className="num">
                  Failed
                </th>
                <th scope="col">Last failure</th>
              </tr>
            </thead>
            <tbody>
              {flaky.map((f) => {
                const d = RunDevice.safeParse(f.device);
                return (
                  <tr key={f.key}>
                    <td>
                      <span className="muted">{CHECK_LABEL[f.check] ?? f.check}:</span> {f.target}
                    </td>
                    <td>
                      <code>{f.page}</code>
                      {d.success && d.data !== "desktop" && (
                        <span className="muted"> · {DEVICE_LABEL[d.data]}</span>
                      )}
                    </td>
                    <td className="num">{f.passed}</td>
                    <td className="num">{f.failed}</td>
                    <td>
                      {f.lastFailedRunId ? (
                        <Link href={`/dashboard/runs/${f.lastFailedRunId}`} className="link">
                          View test
                        </Link>
                      ) : (
                        "–"
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
