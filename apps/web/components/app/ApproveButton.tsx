"use client";

/** Button on the approval page: the same flow as "Run test" on GitHub, with the linked GitHub account. */
import { ErrorToast } from "@/components/ErrorToast";
import Link from "next/link";
import { useState } from "react";

const ERRORS: Record<string, string> = {
  not_approved:
    "The test wasn't started. The reason (write access, monthly limit or a missing API key) is on the pull request.",
  not_pending: "Someone already decided on this request.",
  github_not_linked: "Connect your GitHub account in Settings first.",
  github_login_unknown: "Reconnect your GitHub account in Settings, then try again.",
  two_factor_required: "This team requires two-step verification. Turn it on in Settings first.",
  forbidden: "This request was blocked. Reload the page and try again.",
  github_not_configured: "Approving from Detectline isn't available right now. Approve on GitHub.",
};

export function ApproveButton({
  id,
  estimate,
  login,
}: {
  id: string;
  estimate: string;
  login: string | null;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [runId, setRunId] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  async function approve() {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/me/approvals/${id}/approve`, {
        method: "POST",
        credentials: "include",
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string; runId?: string };
      if (!res.ok) {
        setError(ERRORS[data.error ?? ""] ?? "Something went wrong. Try again.");
        return;
      }
      setDone(true);
      setRunId(data.runId ?? null);
    } catch {
      setError("Couldn't reach Detectline. Check your connection and try again.");
    } finally {
      setBusy(false);
    }
  }

  if (done) {
    return (
      <p className="card__note" role="status">
        Approved. The test is starting.{" "}
        {runId && <Link href={`/dashboard/runs/${runId}`}>Follow it live</Link>}
      </p>
    );
  }
  return (
    <div className="approve__actions">
      <button type="button" className="btn btn--dark" disabled={busy} onClick={approve}>
        {busy ? "Approving…" : `Approve and run (~${estimate})`}
      </button>
      <p className="card__note">
        You&apos;ll approve as{login ? ` @${login}` : " your GitHub account"}. The test runs on this
        account&apos;s Anthropic API key; the estimate counts against monthly limits until it ends.
      </p>
      <ErrorToast message={error} />
    </div>
  );
}
