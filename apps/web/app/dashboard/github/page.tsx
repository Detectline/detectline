import type { Metadata } from "next";
import { ConnectGitHub } from "@/components/app/ConnectGitHub";
import { GITHUB_STATUS, getInstallations, when } from "@/lib/account-data";
import { getPermissions } from "@/lib/team";

export const metadata: Metadata = { title: "GitHub · Detectline" };

export default async function GithubPage({
  searchParams,
}: {
  searchParams: Promise<{ github?: string }>;
}) {
  const status = GITHUB_STATUS[(await searchParams).github ?? ""];
  const [installations, permissions] = await Promise.all([getInstallations(), getPermissions()]);
  const canLink = permissions.linkInstallation;
  return (
    <>
      <header className="page__head">
        <div>
          <h1>GitHub</h1>
          <p>GitHub accounts and organizations whose pull requests are tested here.</p>
        </div>
      </header>
      {status && (
        <p className={`notice notice--${status.tone}`} role="status">
          {status.text}
        </p>
      )}
      {installations.length === 0 ? (
        <ConnectGitHub canLink={canLink} />
      ) : (
        <section className="card">
          <div className="card__head">
            <h2>Connected accounts</h2>
            {canLink && (
              <div className="card__actions card__actions--inline">
                <a href="/api/github/install?existing=1" className="link">
                  Connect an existing installation
                </a>
                <a href="/api/github/install" className="btn btn--dark btn--small">
                  Install on another account
                </a>
              </div>
            )}
          </div>
          <div className="table-wrap">
            <table className="dtable">
              <thead>
                <tr>
                  <th scope="col">Account</th>
                  <th scope="col">Type</th>
                  <th scope="col">Status</th>
                  <th scope="col">Connected</th>
                </tr>
              </thead>
              <tbody>
                {installations.map((i) => (
                  <tr key={i.id}>
                    <td>
                      <a href={`https://github.com/${i.accountLogin}`} className="link">
                        {i.accountLogin}
                      </a>
                    </td>
                    <td className="muted">
                      {i.accountType === "Organization" ? "Organization" : "Personal account"}
                    </td>
                    <td>
                      <span className={`badge badge--${i.suspended ? "muted" : "pass"}`}>
                        {i.suspended ? "Suspended on GitHub" : "Active"}
                      </span>
                    </td>
                    <td className="muted">{i.linkedAt ? when(i.linkedAt) : "–"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="card__note">
            To choose which repositories Detectline can see, open the app&apos;s settings on GitHub
            (Settings → Applications → Detectline → Configure).
          </p>
        </section>
      )}
    </>
  );
}
