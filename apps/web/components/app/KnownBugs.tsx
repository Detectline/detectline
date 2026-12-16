"use client";

/**
 * Problem memory on the repository page: problems found in tests and their status.
 *   Open: still there · Fixed: the same check passed in a later test (the agent re-checks in
 *   later tests) · Came back: was fixed, broke again · Dismissed: false alarm
 */
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { when, type KnownBugView } from "@/lib/account-format";
import { useConfirm } from "./ConfirmDialog";

const STATUS: Record<KnownBugView["status"], { label: string; tone: string }> = {
  open: { label: "Open", tone: "fail" },
  fixed: { label: "Fixed", tone: "pass" },
  dismissed: { label: "Dismissed", tone: "muted" },
};

export function KnownBugs({
  repoId,
  fullName,
  bugs,
}: {
  repoId: number;
  fullName: string;
  bugs: KnownBugView[];
}) {
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const confirm = useConfirm();

  function act(id: string, action: "dismiss" | "reopen", reproduced = false) {
    // A problem that persists on an independent retry is most likely real: ask before marking it
    if (action === "dismiss" && reproduced) {
      confirm.open({
        title: "Mark it as a false alarm anyway?",
        body: "This check also failed when Detectline re-ran it independently, so it's likely a real bug. It won't be reported on this project for 30 days.",
        confirmLabel: "Mark as false alarm",
        danger: true,
        run: async () => {
          await send(id, action);
          return null;
        },
      });
      return;
    }
    void send(id, action);
  }

  async function send(id: string, action: "dismiss" | "reopen") {
    setBusy(id);
    try {
      await fetch(`/api/me/projects/${repoId}/bugs/${id}/${action}`, {
        method: "POST",
        credentials: "include",
      });
      router.refresh();
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className="card notes">
      {confirm.dialog}
      <p className="card__note card__note--top">
        Bugs Detectline found on this repository. When a bug is fixed, later tests re-check it if
        they pass by its page, and the pull request shows whether it came back. Mark a bug as a
        false alarm if it wasn&apos;t real; it won&apos;t be reported for 30 days. If it fails again
        in that time, pull requests still list it.
      </p>
      {bugs.length === 0 ? (
        <p className="card__note">No bugs found yet.</p>
      ) : (
        <ul className="notes__list">
          {bugs.map((b) => {
            const cameBack = b.status === "open" && b.regressions > 0;
            const st = cameBack ? { label: "Came back", tone: "fail" } : STATUS[b.status];
            return (
              <li key={b.id} className="note">
                <div className="note__body">
                  <span className="note__text">
                    <span className={`badge badge--${st.tone}`}>{st.label}</span>{" "}
                    {b.check === "check_amount" ? "Amount" : "Text"} “{b.target}” on{" "}
                    <code>{b.page}</code>
                  </span>
                  <span className="note__quote">{b.description}</span>
                  <span className="note__meta">
                    {b.prNumber && (
                      <>
                        First found in{" "}
                        <a
                          href={`https://github.com/${fullName}/pull/${b.prNumber}`}
                          className="link"
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          PR #{b.prNumber}
                        </a>
                        {" · "}
                      </>
                    )}
                    Seen in {b.occurrences} {b.occurrences === 1 ? "test" : "tests"}
                    {b.regressions > 0 && ` · came back ${b.regressions}×`}
                    {b.fixedAt && b.status === "fixed" && ` · fixed ${when(b.fixedAt)}`}
                    {b.status !== "dismissed" && b.lastReproduced && " · reproduced in a re-run"}
                    {b.status === "dismissed" &&
                      b.dismissedDespiteRepro &&
                      " · marked as a false alarm although it reproduced"}
                    {b.status === "dismissed" &&
                      (b.failedAfterDismissal ?? 0) > 0 &&
                      ` · failed ${b.failedAfterDismissal}× since`}
                    {b.dismissalOverturned &&
                      b.status === "fixed" &&
                      " · was marked as a false alarm, then fixed by a code change"}
                    {b.lastRunId && (
                      <>
                        {" · "}
                        <Link href={`/dashboard/runs/${b.lastRunId}`} className="link">
                          last test
                        </Link>
                      </>
                    )}
                  </span>
                </div>
                <div className="note__actions">
                  {b.status === "dismissed" ? (
                    <button
                      type="button"
                      className="btn btn--glass btn--small"
                      disabled={busy !== null}
                      onClick={() => void act(b.id, "reopen")}
                    >
                      Undo
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="btn btn--glass btn--small"
                      disabled={busy !== null}
                      onClick={() => void act(b.id, "dismiss", b.lastReproduced)}
                      title="Mark as a false alarm"
                    >
                      False alarm
                    </button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
