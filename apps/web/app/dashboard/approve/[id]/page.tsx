import type { Metadata } from "next";
import Link from "next/link";
import { ApproveButton } from "@/components/app/ApproveButton";
import { apiGet } from "@/lib/api";

export const metadata: Metadata = { title: "Approve test · Detectline" };

export interface ApprovalView {
  id: string;
  repo: string;
  prNumber: number;
  prUrl: string;
  previewUrl: string | null;
  status: string;
  estimateUsd: number;
  devices: string[];
  model: string;
  decidedBy: string | null;
  decidedAt: string | null;
  runId: string | null;
  team: string;
  github: { login: string | null } | null;
}

const usd = (n: number) =>
  new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(n);

const STATUS_TEXT: Record<string, string> = {
  approved: "This test was already approved",
  skipped: "This test was skipped",
  expired: "This request expired: the pull request changed or closed",
  waiting_preview: "Waiting for the preview to be ready",
};

/** The "Approve in Detectline" link from Slack: the approval request summary and the approve button. */
export default async function ApprovePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const a = await apiGet<ApprovalView>(`/me/approvals/${encodeURIComponent(id)}`);
  if (!a) {
    return (
      <section className="card">
        <h1 className="approve__title">Approval not found</h1>
        <p className="card__note card__note--top">
          This request doesn&apos;t exist, or it belongs to a team you&apos;re not on. Switch to
          that team or ask its owner to invite you.
        </p>
      </section>
    );
  }
  const decided = a.status !== "pending";
  return (
    <>
      <header className="page__head">
        <div>
          <h1>Approve test</h1>
          <p>
            {a.repo} #{a.prNumber} · {a.team}
          </p>
        </div>
      </header>
      <section className="card">
        <dl className="approve__facts">
          <div>
            <dt>Pull request</dt>
            <dd>
              <a href={a.prUrl} target="_blank" rel="noreferrer">
                {a.repo} #{a.prNumber}
              </a>
            </dd>
          </div>
          {a.previewUrl && (
            <div>
              <dt>Preview</dt>
              <dd>
                <a href={a.previewUrl} target="_blank" rel="noreferrer">
                  {a.previewUrl}
                </a>
              </dd>
            </div>
          )}
          <div>
            <dt>Estimated cost</dt>
            <dd>
              {usd(a.estimateUsd)}
              {a.devices.length > 1 ? ` (${a.devices.length} devices)` : ""}
            </dd>
          </div>
        </dl>
        {decided ? (
          <p className="card__note">
            {STATUS_TEXT[a.status] ?? `Status: ${a.status}`}
            {a.decidedBy ? ` by @${a.decidedBy}` : ""}.
            {a.runId && (
              <>
                {" "}
                <Link href={`/dashboard/runs/${a.runId}`}>See the test</Link>
              </>
            )}
          </p>
        ) : a.github ? (
          <ApproveButton id={a.id} estimate={usd(a.estimateUsd)} login={a.github.login} />
        ) : (
          <p className="card__note">
            To approve from Detectline, connect your GitHub account in{" "}
            <Link href="/dashboard/settings">Settings</Link> first. Approving checks your write
            access to the repository, the same as approving on GitHub.
          </p>
        )}
      </section>
    </>
  );
}
