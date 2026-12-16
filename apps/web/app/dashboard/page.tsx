import type { Metadata } from "next";
import Link from "next/link";
import { ActiveRuns } from "@/components/app/ActiveRuns";
import { DemoStore, type DemoState } from "@/components/app/DemoStore";
import { GetStarted, type Onboarding } from "@/components/app/GetStarted";
import { IssuesList } from "@/components/app/IssuesList";
import { RunsTable } from "@/components/app/RunsTable";
import { StatTiles } from "@/components/app/StatTiles";
import { GITHUB_STATUS, getInstallations, getOverview, getRuns } from "@/lib/account-data";
import { apiGet } from "@/lib/api";
import { getPermissions } from "@/lib/team";

export const metadata: Metadata = { title: "Overview · Detectline" };

export default async function OverviewPage({
  searchParams,
}: {
  searchParams: Promise<{ github?: string }>;
}) {
  const status = GITHUB_STATUS[(await searchParams).github ?? ""];
  const [installations, overview, runs, permissions, onboarding, demo] = await Promise.all([
    getInstallations(),
    getOverview(),
    getRuns(),
    getPermissions(),
    apiGet<Onboarding>("/me/onboarding"),
    apiGet<DemoState>("/me/demo"),
  ]);

  return (
    <>
      <header className="page__head">
        <div>
          <h1>Overview</h1>
          <p>What Detectline tested on your pull requests and what it found.</p>
        </div>
      </header>

      {status && (
        <p className={`notice notice--${status.tone}`} role="status">
          {status.text}
        </p>
      )}
      {onboarding && (
        <GetStarted
          state={onboarding}
          canLink={permissions.linkInstallation}
          canSetKey={permissions.modelKey}
        />
      )}
      {/* Before the first real test: a demo without GitHub (needs the key) */}
      {onboarding && onboarding.modelKey && !onboarding.firstRun && demo && (
        <DemoStore state={demo} />
      )}

      <p className="section-label">Last 30 days</p>
      <StatTiles stats={overview.stats} />

      <ActiveRuns initial={overview.active} />

      <div className="split">
        <section className="card">
          <div className="card__head">
            <h2>Recently detected bugs</h2>
            <Link href="/dashboard/runs?filter=failed" className="link">
              All failed runs
            </Link>
          </div>
          {overview.issues.length ? (
            <IssuesList issues={overview.issues} />
          ) : (
            <p className="card__note">
              No bugs found yet. When a test catches one, it shows up here with what was expected
              and what the preview showed.
            </p>
          )}
        </section>
        <section className="card">
          <div className="card__head">
            <h2>Connected accounts</h2>
            <Link href="/dashboard/github" className="link">
              Manage
            </Link>
          </div>
          {installations.length ? (
            <ul className="accounts">
              {installations.map((i) => (
                <li key={i.id}>
                  <span className="accounts__name">{i.accountLogin}</span>
                  <span className="accounts__meta">
                    {i.accountType === "Organization" ? "Organization" : "Personal"}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="card__note">No GitHub accounts connected.</p>
          )}
        </section>
      </div>

      <section className="card">
        <div className="card__head">
          <h2>Recent test runs</h2>
          <Link href="/dashboard/runs" className="link">
            All runs
          </Link>
        </div>
        {runs.length ? (
          <RunsTable runs={runs.slice(0, 6)} />
        ) : (
          <p className="card__note">
            No test runs yet. Open a pull request in a connected repository: Detectline asks for
            approval once its preview is ready.
          </p>
        )}
      </section>
    </>
  );
}
