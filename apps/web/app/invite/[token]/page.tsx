import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { AcceptInvite } from "@/components/site/AcceptInvite";
import { Nav } from "@/components/site/Nav";
import { Silk } from "@/components/site/Silk";
import { apiGet } from "@/lib/api";
import { getSession } from "@/lib/session";
import { ROLE_LABEL, type TeamRole } from "@/lib/team";

export const metadata: Metadata = { title: "Team invitation · Detectline" };

interface Preview {
  state: "ok" | "invalid" | "revoked" | "accepted" | "expired" | "wrong_email";
  teamName?: string;
  role?: TeamRole;
  inviter?: string | null;
  email?: string;
  signedInAs?: string;
}

const STATE_TEXT: Record<Exclude<Preview["state"], "ok" | "wrong_email">, string> = {
  invalid: "This invitation link isn't valid. Ask for a new one.",
  revoked: "This invitation was cancelled. Ask for a new one.",
  accepted: "This invitation was already used. Each link works once.",
  expired: "This invitation has expired. Ask for a new one.",
};

/** Team invitation: sign-in required; only the invited email can accept it. */
export default async function InvitePage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const back = `/invite/${encodeURIComponent(token)}`;
  if (!(await getSession())) redirect(`/sign-in?next=${encodeURIComponent(back)}`);
  const preview = (await apiGet<Preview>(`/invitations/${encodeURIComponent(token)}`)) ?? {
    state: "invalid" as const,
  };

  return (
    <>
      <Nav />
      <main className="hero--fill hero--auth">
        <Silk staticImage />
        <div className="wrap">
          <section className="form auth-card">
            {preview.state === "ok" ? (
              <>
                <div className="auth-card__head">
                  <h1>Join {preview.teamName}?</h1>
                  <p>
                    {preview.inviter ? `${preview.inviter} invited you` : "You were invited"} to
                    join <strong>{preview.teamName}</strong> as a{" "}
                    {ROLE_LABEL[preview.role ?? "member"].toLowerCase()}. You&apos;ll see the
                    team&apos;s projects and test runs.
                  </p>
                </div>
                <AcceptInvite token={token} />
              </>
            ) : preview.state === "wrong_email" ? (
              <div className="auth-card__head">
                <h1>This invitation is for someone else.</h1>
                <p>
                  It was sent to <strong>{preview.email}</strong>, but you&apos;re signed in as{" "}
                  <strong>{preview.signedInAs}</strong>. Sign in with the invited address to accept
                  it.
                </p>
              </div>
            ) : (
              <div className="auth-card__head">
                <h1>Invitation unavailable</h1>
                <p>{STATE_TEXT[preview.state]}</p>
                <p>
                  <Link href="/dashboard" className="link">
                    Go to your dashboard
                  </Link>
                </p>
              </div>
            )}
          </section>
        </div>
      </main>
    </>
  );
}
