import Link from "next/link";
import { RESULT, costUsd, deviceLabel, modelLabel, when, type RunRow } from "@/lib/account-format";

/** Test runs table (the latest 5 on Overview, all of them on the Test runs page). */
export function RunsTable({ runs, compact = false }: { runs: RunRow[]; compact?: boolean }) {
  return (
    <div className="table-wrap">
      <table className={`dtable${compact ? " dtable--compact" : ""}`}>
        <thead>
          <tr>
            <th scope="col">Pull request</th>
            <th scope="col">Result</th>
            {!compact && <th scope="col">Approved by</th>}
            <th scope="col" className="num">
              API cost
            </th>
            <th scope="col">Started</th>
          </tr>
        </thead>
        <tbody>
          {runs.map((r) => (
            <tr key={r.id}>
              <td>
                <Link href={`/dashboard/runs/${r.id}`} className="link">
                  {r.repoFullName && r.prNumber ? `${r.repoFullName}#${r.prNumber}` : r.flowName}
                </Link>
                {r.headSha && <code>{r.headSha.slice(0, 7)}</code>}
                {deviceLabel(r.device) && (
                  <span className="dtable__device">{deviceLabel(r.device)}</span>
                )}
                {modelLabel(r.modelTier) && (
                  <span className="dtable__device">{modelLabel(r.modelTier)}</span>
                )}
              </td>
              <td>
                <span className={`badge badge--${RESULT[r.status].tone}`}>
                  {RESULT[r.status].label}
                </span>
              </td>
              {!compact && (
                <td className="muted">
                  {r.trigger === "schedule"
                    ? "Scheduled"
                    : r.trigger === "demo"
                      ? "Demo store"
                      : (r.triggeredBy ?? "–")}
                </td>
              )}
              <td className="num">
                {r.costUsd !== null ? (
                  <>
                    {costUsd(r.costUsd)}
                    {r.stepCount ? <span className="dtable__cost">{r.stepCount} steps</span> : null}
                  </>
                ) : (
                  "–"
                )}
              </td>
              <td className="muted">{when(r.createdAt)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
