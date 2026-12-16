"use client";

/**
 * Saved flows on the project page: write a flow (e.g. "Checkout") once, then call it by name with
 * "@detectline checkout" on a PR, --flow in the CLI or in Claude Code (MCP)
 * (api: routes/saved-flows.ts).
 */
import { ErrorToast } from "@/components/ErrorToast";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { useConfirm } from "./ConfirmDialog";

interface Flow {
  id: string;
  name: string;
  instructions: string;
}

const ERRORS: Record<string, string> = {
  invalid:
    "Use a name of up to 40 letters, numbers, spaces, - or _, and at least 10 characters of instructions.",
  duplicate: "This project already has a flow with that name.",
  too_many: "A project can have up to 20 saved flows.",
  forbidden_role: "Only the team owner and moderators can change saved flows.",
};

export function SavedFlows({ repoId }: { repoId: number }) {
  const base = `/api/me/projects/${repoId}/flows`;
  const [flows, setFlows] = useState<Flow[] | null>(null);
  const [editing, setEditing] = useState<string | "new" | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const confirm = useConfirm();

  const load = useCallback(async () => {
    const res = await fetch(base, { credentials: "include" }).catch(() => null);
    if (!res?.ok) return setError("Couldn't load saved flows. Reload the page to try again.");
    setFlows(((await res.json()) as { flows: Flow[] }).flows);
  }, [base]);

  useEffect(() => {
    void load();
  }, [load]);

  async function send(path: string, method: string, body?: unknown) {
    setBusy(true);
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
        return false;
      }
      await load();
      return true;
    } finally {
      setBusy(false);
    }
  }

  async function save(e: FormEvent<HTMLFormElement>, id: string | "new") {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const body = {
      name: String(f.get("name") ?? ""),
      instructions: String(f.get("instructions") ?? ""),
    };
    const ok = id === "new" ? await send("", "POST", body) : await send(`/${id}`, "PATCH", body);
    if (ok) setEditing(null);
  }

  const form = (id: string | "new", flow?: Flow) => (
    <form className="sched__form" onSubmit={(e) => void save(e, id)}>
      <label>
        Name
        <input
          name="name"
          className="notes__input"
          maxLength={40}
          defaultValue={flow?.name}
          placeholder="Checkout"
          required
        />
      </label>
      <label className="sched__wide">
        What to test
        <textarea
          name="instructions"
          className="notes__input"
          rows={3}
          maxLength={2000}
          defaultValue={flow?.instructions}
          placeholder="Sign in as the Customer account, add two products to the cart, apply SPRING10, check every amount and pay with the test card."
          required
        />
      </label>
      <div className="sched__actions sched__wide">
        <button type="submit" className="btn btn--dark btn--small" disabled={busy}>
          {busy ? "Saving…" : "Save"}
        </button>
        <button
          type="button"
          className="btn btn--glass btn--small"
          onClick={() => setEditing(null)}
        >
          Cancel
        </button>
      </div>
    </form>
  );

  return (
    <section className="card">
      {confirm.dialog}
      <div className="card__head">
        <h2>Saved flows</h2>
        {editing === null && (
          <button
            type="button"
            className="btn btn--glass btn--small"
            onClick={() => setEditing("new")}
            disabled={flows !== null && flows.length >= 20}
          >
            Add a flow
          </button>
        )}
      </div>
      <p className="card__note card__note--top">
        Write a flow once and run it by name: comment <code>@detectline checkout</code> on a pull
        request (add <code>: …</code> for extra instructions), use <code>--flow Checkout</code> in
        the CLI, or ask Claude Code to run it.
      </p>
      <ErrorToast message={error} />
      {editing === "new" && form("new")}
      {flows !== null && flows.length === 0 && editing === null && (
        <p className="card__note">No saved flows yet.</p>
      )}
      {flows !== null && flows.length > 0 && (
        <ul className="notes__list">
          {flows.map((f) =>
            editing === f.id ? (
              <li key={f.id}>{form(f.id, f)}</li>
            ) : (
              <li key={f.id} className="note">
                <div className="note__text">
                  <strong>{f.name}</strong>
                  <span className="muted flow__text">{f.instructions}</span>
                  <code className="flow__cmd">@detectline {f.name.toLowerCase()}</code>
                </div>
                <button
                  type="button"
                  className="btn btn--glass btn--small"
                  disabled={busy || editing !== null}
                  onClick={() => setEditing(f.id)}
                >
                  Edit
                </button>
                <button
                  type="button"
                  className="btn btn--glass btn--small"
                  disabled={busy || editing !== null}
                  onClick={() =>
                    confirm.open({
                      title: `Delete the saved flow "${f.name}"?`,
                      body: "Tests started with this flow's name from the API or CLI will stop working.",
                      confirmLabel: "Delete flow",
                      danger: true,
                      run: async () => {
                        await send(`/${f.id}`, "DELETE");
                        return null;
                      },
                    })
                  }
                >
                  Delete
                </button>
              </li>
            ),
          )}
        </ul>
      )}
    </section>
  );
}
