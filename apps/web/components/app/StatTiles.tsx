import { duration, type Overview } from "@/lib/account-format";

/** Change against the previous 30 days; hidden when the previous period is empty. */
function Change({ now, prev, unit }: { now: number; prev: number | null; unit: "%" | "pt" }) {
  if (prev === null || (unit === "%" && prev === 0)) return null;
  const diff = unit === "%" ? ((now - prev) / prev) * 100 : (now - prev) * 100;
  if (Math.abs(diff) < 0.05) return <span className="delta">No change vs previous 30 days</span>;
  const up = diff > 0;
  return (
    <span className={`delta delta--${up ? "up" : "down"}`}>
      {up ? "↑" : "↓"} {Math.abs(diff).toFixed(1)}
      {unit === "%" ? "%" : " pts"} vs previous 30 days
    </span>
  );
}

export function StatTiles({ stats }: { stats: Overview["stats"] }) {
  return (
    <section className="tiles" aria-label="Last 30 days">
      <div className="tile">
        <span className="tile__label">Tests executed</span>
        <span className="tile__value">{stats.runs}</span>
        <Change now={stats.runs} prev={stats.runsPrev} unit="%" />
      </div>
      <div className="tile tile--bug">
        <span className="tile__label">Bugs detected</span>
        <span className="tile__value">{stats.bugs}</span>
        <span className="tile__sub">
          {stats.bugPullRequests
            ? `In ${stats.bugPullRequests} pull request${stats.bugPullRequests === 1 ? "" : "s"}`
            : "None in the last 30 days"}
        </span>
      </div>
      <div className="tile">
        <span className="tile__label">Pass rate</span>
        <span className="tile__value">
          {stats.passRate === null ? "–" : `${(stats.passRate * 100).toFixed(1)}%`}
        </span>
        {stats.passRate !== null ? (
          <Change now={stats.passRate} prev={stats.passRatePrev} unit="pt" />
        ) : (
          <span className="tile__sub">No finished tests yet</span>
        )}
      </div>
      <div className="tile">
        <span className="tile__label">Avg. execution time</span>
        <span className="tile__value">{duration(stats.avgDurationMs)}</span>
        <span className="tile__sub">Per test run</span>
      </div>
    </section>
  );
}
