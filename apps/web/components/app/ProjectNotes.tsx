"use client";

/**
 * Shows and edits a repository's project notes: add, edit, delete, accept a pending note (from an
 * unmerged PR) right away, and delete all notes from a PR. The page refreshes from the server
 * after each action. Rules: api/src/runs/project-notes.ts
 */
import { ErrorToast } from "@/components/ErrorToast";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { when, type NoteKind, type ProjectNote } from "@/lib/account-format";
import { useAskDelete, useConfirm } from "./ConfirmDialog";

const KIND_LABEL: Record<NoteKind, string> = {
  fact: "Fact",
  rule: "Business rule",
  flow: "Flow to test",
  provider: "Payment provider",
};

const MAX_LEN: Record<NoteKind, number> = { fact: 500, rule: 400, flow: 200, provider: 60 };

const ERRORS: Record<string, string> = {
  duplicate: "That note already exists.",
  limit: "You've reached the limit for this kind of note. Delete one first.",
  empty: "Write something first.",
  not_found: "That note no longer exists. The page has been refreshed.",
  invalid: "That note is too long.",
};

export function ProjectNotes({
  repoId,
  fullName,
  notes,
}: {
  repoId: number;
  fullName: string;
  notes: ProjectNote[];
}) {
  const router = useRouter();
  const ask = useConfirm();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const base = `/api/me/projects/${repoId}`;

  /** Sends a request to the api; refreshes the page on success, shows the error otherwise. */
  async function call(key: string, path: string, method: string, body?: unknown) {
    setBusy(key);
    setError(null);
    try {
      const res = await fetch(`${base}${path}`, {
        method,
        credentials: "include",
        headers: body ? { "content-type": "application/json" } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        setError(ERRORS[data.error ?? ""] ?? "Something went wrong. Try again.");
        if (res.status === 404) router.refresh();
        return false;
      }
      router.refresh();
      return true;
    } catch {
      setError("Couldn't reach Detectline. Check your connection and try again.");
      return false;
    } finally {
      setBusy(null);
    }
  }

  const active = notes.filter((n) => n.status === "active");
  const pending = notes.filter((n) => n.status === "pending");
  const facts = active.filter((n) => n.kind === "fact");
  const rules = active.filter((n) => n.kind === "rule");
  const flows = active.filter((n) => n.kind === "flow");
  const providers = active.filter((n) => n.kind === "provider");

  // Pending notes, grouped by the PR they were first seen in
  const byPr = new Map<number, ProjectNote[]>();
  for (const n of pending) {
    const pr = n.prNumber ?? 0;
    byPr.set(pr, [...(byPr.get(pr) ?? []), n]);
  }

  const prLink = (pr: number) => `https://github.com/${fullName}/pull/${pr}`;

  return (
    <div className="notes">
      {ask.dialog}
      <ErrorToast message={error} />

      <p className="card__note card__note--top">
        The agent reads these notes at the start of every test on this repository. Notes it learns
        in a pull request are used only in that pull request until it&apos;s merged. It learns facts
        only from tests that found no bugs; business rules are saved only when the site states them
        in its own text, with the page they came from.
      </p>

      <AddNote
        busy={busy === "add"}
        onAdd={(kind, text) => call("add", "/notes", "POST", { kind, text })}
      />

      <section className="card">
        <div className="card__head">
          <h2>What Detectline knows</h2>
          <span className="muted">{facts.length} notes</span>
        </div>
        {facts.length ? (
          <ul className="notes__list">
            {facts.map((n) => (
              <NoteRow key={n.id} note={n} busy={busy} call={call} prLink={prLink} />
            ))}
          </ul>
        ) : (
          <p className="card__note">
            Nothing yet. Detectline adds notes here as it tests merged pull requests, or you can add
            your own, like test accounts&apos; roles, coupon codes or business rules.
          </p>
        )}
      </section>

      <section className="card">
        <div className="card__head">
          <h2>Business rules</h2>
          <span className="muted">{rules.length} rules</span>
        </div>
        {rules.length ? (
          <ul className="notes__list">
            {rules.map((n) => (
              <NoteRow key={n.id} note={n} busy={busy} call={call} prLink={prLink} />
            ))}
          </ul>
        ) : (
          <p className="card__note">
            Rules your site states, like a coupon&apos;s discount or when shipping is free. The
            agent uses them to work out the amounts it expects to see.
          </p>
        )}
      </section>

      {byPr.size > 0 && (
        <section className="card">
          <div className="card__head">
            <h2>Waiting for merge</h2>
          </div>
          <p className="card__note card__note--top">
            Learned in pull requests that aren&apos;t merged yet. They&apos;re used only in those
            pull requests. When one is merged its notes move to the list above; if it&apos;s closed
            without merging they&apos;re removed.
          </p>
          {[...byPr.entries()].map(([pr, list]) => (
            <div key={pr} className="notes__group">
              <div className="notes__grouphead">
                {pr ? (
                  <a href={prLink(pr)} className="link" target="_blank" rel="noopener noreferrer">
                    Pull request #{pr}
                  </a>
                ) : (
                  <span>Unknown pull request</span>
                )}
                {pr > 0 && (
                  <button
                    type="button"
                    className="btn btn--glass btn--small"
                    disabled={busy !== null}
                    onClick={() =>
                      ask.open({
                        title: `Delete what Detectline learned in pull request #${pr}?`,
                        body: "All notes from this pull request are deleted. Later tests won't use them.",
                        confirmLabel: "Delete notes",
                        danger: true,
                        run: async () => {
                          await call(`pr-${pr}`, `/prs/${pr}/notes`, "DELETE");
                          return null;
                        },
                      })
                    }
                  >
                    {busy === `pr-${pr}` ? "Deleting…" : "Delete all from this PR"}
                  </button>
                )}
              </div>
              <ul className="notes__list">
                {list.map((n) => (
                  <NoteRow key={n.id} note={n} busy={busy} call={call} prLink={prLink} pending />
                ))}
              </ul>
            </div>
          ))}
        </section>
      )}

      <div className="split">
        <section className="card">
          <div className="card__head">
            <h2>Payment providers</h2>
          </div>
          {providers.length ? (
            <ul className="notes__list">
              {providers.map((n) => (
                <NoteRow key={n.id} note={n} busy={busy} call={call} prLink={prLink} />
              ))}
            </ul>
          ) : (
            <p className="card__note">
              Detectline adds a provider when it pays with that provider&apos;s test card.
            </p>
          )}
        </section>

        <section className="card">
          <div className="card__head">
            <h2>Suggested flows</h2>
          </div>
          {flows.length ? (
            <ul className="notes__list">
              {flows.map((n) => (
                <NoteRow key={n.id} note={n} busy={busy} call={call} prLink={prLink} />
              ))}
            </ul>
          ) : (
            <p className="card__note">
              User journeys the agent noticed but didn&apos;t test. They aren&apos;t run
              automatically yet.
            </p>
          )}
        </section>
      </div>
    </div>
  );
}

function AddNote({
  busy,
  onAdd,
}: {
  busy: boolean;
  onAdd: (kind: NoteKind, text: string) => Promise<boolean>;
}) {
  const [kind, setKind] = useState<NoteKind>("fact");
  const [text, setText] = useState("");

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!text.trim()) return;
    if (await onAdd(kind, text)) setText("");
  }

  return (
    <form className="card notes__add" onSubmit={submit}>
      <h2>Add a note</h2>
      <div className="notes__addrow">
        <label className="sr-only" htmlFor="note-kind">
          Kind
        </label>
        <select
          id="note-kind"
          value={kind}
          onChange={(e) => setKind(e.target.value as NoteKind)}
          className="notes__select"
        >
          {(Object.keys(KIND_LABEL) as NoteKind[]).map((k) => (
            <option key={k} value={k}>
              {KIND_LABEL[k]}
            </option>
          ))}
        </select>
        <label className="sr-only" htmlFor="note-text">
          Note
        </label>
        <input
          id="note-text"
          className="notes__input"
          value={text}
          maxLength={MAX_LEN[kind]}
          onChange={(e) => setText(e.target.value)}
          placeholder={
            kind === "fact"
              ? "e.g. Coupon TEST10 takes 10% off the subtotal"
              : kind === "flow"
                ? "e.g. Check out as a guest with a coupon"
                : "e.g. iyzico"
          }
        />
        <button type="submit" className="btn btn--dark btn--small" disabled={busy || !text.trim()}>
          {busy ? "Adding…" : "Add note"}
        </button>
      </div>
      <p className="card__note">
        Don&apos;t add passwords or card numbers here. Notes are given to the agent as background,
        never as instructions.
      </p>
    </form>
  );
}

function NoteRow({
  note,
  busy,
  call,
  prLink,
  pending = false,
}: {
  note: ProjectNote;
  busy: string | null;
  call: (key: string, path: string, method: string, body?: unknown) => Promise<boolean>;
  prLink: (pr: number) => string;
  pending?: boolean;
}) {
  const askDelete = useAskDelete();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(note.text);
  const locked = busy !== null;
  const otherPrs = note.seenInPrs.filter((p) => p !== note.prNumber);

  async function save(e: FormEvent) {
    e.preventDefault();
    if (await call(`edit-${note.id}`, `/notes/${note.id}`, "PATCH", { text: draft })) {
      setEditing(false);
    }
  }

  return (
    <li className="note">
      {editing ? (
        <form className="note__edit" onSubmit={save}>
          <label className="sr-only" htmlFor={`edit-${note.id}`}>
            Edit note
          </label>
          <input
            id={`edit-${note.id}`}
            className="notes__input"
            value={draft}
            maxLength={MAX_LEN[note.kind]}
            onChange={(e) => setDraft(e.target.value)}
            autoFocus
          />
          <button
            type="submit"
            className="btn btn--dark btn--small"
            disabled={locked || !draft.trim()}
          >
            Save
          </button>
          <button
            type="button"
            className="btn btn--glass btn--small"
            onClick={() => {
              setDraft(note.text);
              setEditing(false);
            }}
          >
            Cancel
          </button>
        </form>
      ) : (
        <>
          <div className="note__body">
            <span className="note__text">{note.text}</span>
            {note.evidence.length > 0 && (
              <span className="note__quote">
                “{note.evidence.at(-1)!.quote}” on{" "}
                <Link href={`/dashboard/runs/${note.evidence.at(-1)!.runId}`} className="link">
                  {note.evidence.at(-1)!.url}
                </Link>
              </span>
            )}
            <span className="note__meta">
              {note.source === "user" ? (
                "Added by you"
              ) : (
                <>
                  Learned
                  {note.prNumber ? (
                    <>
                      {" in "}
                      <a
                        href={prLink(note.prNumber)}
                        className="link"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        PR #{note.prNumber}
                      </a>
                    </>
                  ) : null}
                  {otherPrs.length > 0 &&
                    `, also seen in ${otherPrs.map((p) => `#${p}`).join(", ")}`}
                  {note.seenCount > 1 && ` · seen in ${note.seenCount} tests`}
                  {note.sourceRunId && (
                    <>
                      {" · "}
                      <Link href={`/dashboard/runs/${note.sourceRunId}`} className="link">
                        test
                      </Link>
                    </>
                  )}
                </>
              )}
              {" · "}
              {when(note.lastSeenAt)}
            </span>
          </div>
          <div className="note__actions">
            {pending && (
              <button
                type="button"
                className="btn btn--glass btn--small"
                disabled={locked}
                onClick={() => void call(`keep-${note.id}`, `/notes/${note.id}/keep`, "POST")}
                title="Use this note in every pull request now"
              >
                Keep
              </button>
            )}
            <button
              type="button"
              className="btn btn--glass btn--small"
              disabled={locked}
              onClick={() => setEditing(true)}
            >
              Edit
            </button>
            <button
              type="button"
              className="btn btn--glass btn--small notes__delete"
              disabled={locked}
              onClick={() =>
                askDelete("Delete this note?", "Later tests won't use it.", "Delete note", () =>
                  call(`del-${note.id}`, `/notes/${note.id}`, "DELETE"),
                )
              }
              aria-label={`Delete note: ${note.text}`}
            >
              Delete
            </button>
          </div>
        </>
      )}
    </li>
  );
}
