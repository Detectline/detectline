import type { Metadata } from "next";
import Link from "next/link";
import { getProjects, when } from "@/lib/account-data";

export const metadata: Metadata = { title: "Projects · Detectline" };

/** Projects: connected repositories and what Detectline knows about each. */
export default async function ProjectsPage() {
  const repos = await getProjects();
  return (
    <>
      <header className="page__head">
        <div>
          <h1>Projects</h1>
          <p>
            What Detectline knows about each repository. The agent reads these notes at the start of
            every test.
          </p>
        </div>
      </header>

      {repos.length === 0 ? (
        <section className="card">
          <h2>No repositories yet</h2>
          <p className="card__note">
            Connect GitHub to see your repositories here.{" "}
            <Link href="/dashboard/github" className="link">
              Go to GitHub
            </Link>
          </p>
        </section>
      ) : (
        <section className="card">
          <div className="table-wrap">
            <table className="dtable">
              <thead>
                <tr>
                  <th scope="col">Repository</th>
                  <th scope="col" className="num">
                    Notes
                  </th>
                  <th scope="col" className="num">
                    Waiting for merge
                  </th>
                  <th scope="col">Last learned</th>
                </tr>
              </thead>
              <tbody>
                {repos.map((r) => (
                  <tr key={r.repoId}>
                    <td>
                      <Link href={`/dashboard/projects/${r.repoId}`} className="link nowrap">
                        {r.fullName}
                      </Link>
                    </td>
                    <td className="num">{r.active}</td>
                    <td className="num">{r.pending || <span className="muted">0</span>}</td>
                    <td className="muted">{r.lastLearnedAt ? when(r.lastLearnedAt) : "Not yet"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </>
  );
}
