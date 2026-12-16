import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { Nav } from "@/components/site/Nav";
import { Silk } from "@/components/site/Silk";
import { LinkInstallation } from "@/components/site/LinkInstallation";
import { apiGet } from "@/lib/api";
import { getSession } from "@/lib/session";

export const metadata: Metadata = { title: "Link your GitHub installation" };

interface Pending {
  accountLogin: string;
  accountType: string;
  githubLogin: string;
  teamName?: string;
}

export default async function LinkPage({
  searchParams,
}: {
  searchParams: Promise<{ token?: string }>;
}) {
  const { token = "" } = await searchParams;
  const session = await getSession();
  if (!session) {
    redirect(`/sign-in?next=${encodeURIComponent(`/github/link?token=${token}`)}`);
  }
  const pending = token
    ? await apiGet<Pending>(`/github/link?token=${encodeURIComponent(token)}`)
    : null;

  return (
    <>
      <Nav />
      <main className="hero--fill hero--auth">
        <Silk staticImage />
        <div className="wrap">
          <section className="form auth-card">
            {pending ? (
              <>
                <div className="auth-card__head">
                  <h1>Link {pending.accountLogin}?</h1>
                  <p>
                    Detectline will test pull requests in the{" "}
                    {pending.accountType === "Organization" ? "organization" : "account"}{" "}
                    <strong>{pending.accountLogin}</strong> and run approved tests on the Anthropic
                    key of the <strong>{pending.teamName || session.user.email}</strong> team.
                    Everyone on the team will see its projects and runs.
                  </p>
                </div>
                <p className="auth-card__body">
                  You signed in to GitHub as <strong>{pending.githubLogin}</strong>. Only link
                  installations you set up yourself.
                </p>
                <LinkInstallation token={token} />
              </>
            ) : (
              <div className="auth-card__head">
                <h1>This link has expired.</h1>
                <p>
                  Open your dashboard and choose <strong>Connect GitHub</strong> to start again.
                  Only the team owner can connect GitHub.
                </p>
              </div>
            )}
          </section>
        </div>
      </main>
    </>
  );
}
