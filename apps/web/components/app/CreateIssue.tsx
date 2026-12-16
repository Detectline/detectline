"use client";

/**
 * On a test that found a problem: opens an issue in the project's tracker (GitHub Issues, Linear,
 * Jira) in one click; shows its link if already opened (api: routes/issues.ts).
 */
import { ErrorToast } from "@/components/ErrorToast";
import { useState } from "react";
import { ISSUE_TRACKER_LABEL, type IssueTrackerView } from "@/lib/account-format";

const ERRORS: Record<string, string> = {
  github_permission:
    "GitHub didn't allow it. Give the Detectline GitHub app Issues: Read and write permission, then try again.",
  github_unavailable: "Issues are turned off for this repository on GitHub.",
  linear_auth: "Linear didn't accept the API key. Save a new one in the project's settings.",
  linear_team: "Linear has no team with that key. Check the team key in the project's settings.",
  jira_auth: "Jira didn't accept the email and API token. Check them in the project's settings.",
  jira_project: "Jira has no project with that key. Check it in the project's settings.",
  no_tracker: "Set up an issue tracker in the project's settings first.",
  in_progress: "An issue is already being created. Refresh in a moment.",
};

export function CreateIssue({
  runId,
  tracker,
  issue,
}: {
  runId: string;
  tracker: IssueTrackerView["tracker"] | null;
  issue: { url: string; key: string | null } | null;
}) {
  const [created, setCreated] = useState(issue);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function create() {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/me/runs/${runId}/issue`, {
        method: "POST",
        credentials: "include",
      });
      const data = (await res.json().catch(() => ({}))) as {
        url?: string;
        key?: string | null;
        error?: string;
      };
      if (!res.ok || !data.url) {
        setError(
          ERRORS[data.error ?? ""] ?? "The issue tracker didn't respond. Try again in a moment.",
        );
        return;
      }
      setCreated({ url: data.url, key: data.key ?? null });
    } catch {
      setError("Couldn't reach Detectline. Check your connection and try again.");
    } finally {
      setBusy(false);
    }
  }

  if (created) {
    return (
      <p className="card__note card__note--top">
        Issue opened:{" "}
        <a href={created.url} className="link" target="_blank" rel="noreferrer">
          {created.key ?? "view it"}
        </a>
      </p>
    );
  }
  if (!tracker) {
    return (
      <p className="card__note card__note--top">
        To open an issue from this test, choose GitHub Issues, Linear or Jira under{" "}
        <em>Issue tracker</em> in the project&apos;s settings.
      </p>
    );
  }
  return (
    <>
      <p className="card__note card__note--top">
        Opens an issue with what failed, the steps and a link back to this test.
      </p>
      <button
        type="button"
        className="btn btn--dark btn--small"
        disabled={busy}
        onClick={() => void create()}
      >
        {busy ? "Creating…" : `Create issue in ${ISSUE_TRACKER_LABEL[tracker]}`}
      </button>
      <ErrorToast message={error} />
    </>
  );
}
