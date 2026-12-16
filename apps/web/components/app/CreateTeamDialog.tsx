"use client";

/**
 * New team dialog: name, optional description and logo; the new team becomes selected and the Team
 * page loads with it. Used by the team menu in the sidebar and the tabs on the Team page.
 */
import { ErrorToast } from "@/components/ErrorToast";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { createTeam } from "@/lib/team-client";
import { LogoPicker } from "./LogoPicker";

export function CreateTeamDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const formRef = useRef<HTMLFormElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [logo, setLogo] = useState<string | null>(null);

  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) {
      setError(null);
      setLogo(null);
      setName("");
      setBusy(false);
      formRef.current?.reset();
      // showModal focuses the first field (team name)
      d.showModal();
    } else if (!open && d.open) d.close();
  }, [open]);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const data = new FormData(form);
    const teamName = String(data.get("name") ?? "").trim();
    if (!teamName) return;
    setBusy(true);
    const err = await createTeam(teamName, String(data.get("description") ?? "").trim(), logo);
    if (err) {
      setError(err);
      setBusy(false);
      return;
    }
    window.location.assign("/dashboard/team");
  }

  return (
    <dialog
      ref={ref}
      className="modal"
      aria-labelledby={titleId}
      onClose={onClose}
      onClick={(e) => {
        // Clicking outside the dialog (the backdrop) closes it
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <form ref={formRef} className="modal__body" onSubmit={submit}>
        <h2 id={titleId}>Create a team</h2>
        <p className="modal__note">
          A new team has its own Anthropic key, GitHub connection and projects. You&apos;ll be its
          owner and can invite people after it&apos;s created.
        </p>
        <label className="modal__field">
          <span>Team name</span>
          <input
            className="notes__input"
            name="name"
            required
            maxLength={80}
            placeholder="e.g. Acme QA"
            autoComplete="off"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <label className="modal__field">
          <span>
            Description <span className="modal__optional">(optional)</span>
          </span>
          <textarea
            className="notes__input modal__textarea"
            name="description"
            maxLength={280}
            rows={3}
            placeholder="What this team works on"
          />
        </label>
        <div className="modal__field">
          <span>
            Logo <span className="modal__optional">(optional)</span>
          </span>
          <LogoPicker name={name} value={logo} onChange={setLogo} disabled={busy} />
        </div>
        <ErrorToast message={error} />
        <div className="modal__actions">
          <button type="button" className="btn btn--glass btn--small" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn btn--dark btn--small" disabled={busy}>
            {busy ? "Creating…" : "Create team"}
          </button>
        </div>
      </form>
    </dialog>
  );
}
