"use client";

/**
 * The app map on the repository page: the pages the agent saw in tests and which fields and
 * buttons each has. The agent uses it in later tests to know where it can go. People can
 * remove a page (it's added back if seen again).
 */
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { when, type AppPageView } from "@/lib/account-format";
import { useAskDelete } from "./ConfirmDialog";

export function AppPages({ repoId, pages }: { repoId: number; pages: AppPageView[] }) {
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const askDelete = useAskDelete();

  async function remove(id: string) {
    setBusy(id);
    try {
      await fetch(`/api/me/projects/${repoId}/pages/${id}`, {
        method: "DELETE",
        credentials: "include",
      });
      router.refresh();
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className="card notes">
      <p className="card__note card__note--top">
        Pages Detectline has seen while testing, and what&apos;s on them. The agent uses this map to
        find its way. Pages first seen in an unmerged pull request are only used there.
      </p>
      {pages.length === 0 ? (
        <p className="card__note">No pages yet. They appear after the first test.</p>
      ) : (
        <ul className="notes__list">
          {pages.map((p) => (
            <li key={p.id} className="note">
              <div className="note__body">
                <span className="note__text">
                  <code>{p.path}</code> {p.title && <span className="muted">· {p.title}</span>}
                </span>
                <span className="note__meta">
                  {[
                    p.fields.length ? `Fields: ${p.fields.slice(0, 5).join(", ")}` : "",
                    p.buttons.length ? `Buttons: ${p.buttons.slice(0, 5).join(", ")}` : "",
                  ]
                    .filter(Boolean)
                    .join(" · ") || "No fields or buttons"}
                </span>
                <span className="note__meta">
                  {p.status === "pending" && p.prNumber ? `Waiting for PR #${p.prNumber} · ` : ""}
                  Seen in {p.seenCount} {p.seenCount === 1 ? "test" : "tests"} ·{" "}
                  {when(p.lastSeenAt)}
                  {p.lastRunId && (
                    <>
                      {" · "}
                      <Link href={`/dashboard/runs/${p.lastRunId}`} className="link">
                        last test
                      </Link>
                    </>
                  )}
                </span>
              </div>
              <div className="note__actions">
                <button
                  type="button"
                  className="btn btn--glass btn--small notes__delete"
                  disabled={busy !== null}
                  onClick={() =>
                    askDelete(
                      `Remove ${p.path} from the map?`,
                      "Detectline stops suggesting this page in tests. If a later test visits it again, it comes back.",
                      "Remove",
                      () => remove(p.id),
                    )
                  }
                  aria-label={`Remove ${p.path} from the map`}
                >
                  Remove
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
