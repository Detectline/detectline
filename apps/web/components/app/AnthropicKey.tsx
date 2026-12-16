"use client";

/**
 * The team's Anthropic API key (Usage page). Tests run on this key, so Anthropic bills the team
 * directly. The key is checked with Anthropic before it's saved, stored encrypted and never shown
 * again: only its last characters are. The owner adds, replaces or removes it.
 */
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { ErrorToast } from "@/components/ErrorToast";
import { request, useAsk } from "@/components/app/ConfirmDialog";
import { toast } from "@/lib/toast";

export type ModelKeyView = {
  hasKey: boolean;
  hint: string | null;
  setAt: string | null;
  /** The server has its own key that tests fall back to */
  canEdit: boolean;
  secretsEnabled: boolean;
};

const ERRORS: Record<string, string> = {
  invalid_format: "That doesn't look like an Anthropic API key. Keys start with sk-ant-.",
  invalid_key: "Anthropic didn't accept this key. Check that it's active and copied in full.",
  anthropic_unreachable: "We couldn't reach Anthropic to check the key. Try again in a minute.",
  secrets_disabled: "This server can't store secrets yet. Set SECRETS_KEY and restart the api.",
  forbidden: "Only the team's owner can change the API key.",
};

const date = (iso: string) =>
  new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });

export function AnthropicKey({ view }: { view: ModelKeyView }) {
  const router = useRouter();
  const ask = useAsk();
  const [editing, setEditing] = useState(!view.hasKey);
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(null);
    if (!key.trim()) return;
    setBusy(true);
    try {
      const res = await fetch("/api/me/team/model-key", {
        method: "PUT",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ key: key.trim() }),
      });
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        setError(ERRORS[body.error ?? ""] ?? "Couldn't save the key. Try again.");
        return;
      }
      setKey("");
      setEditing(false);
      toast.success("API key saved. Tests now run on it.");
      router.refresh();
    } catch {
      setError("Couldn't save the key. Try again.");
    } finally {
      setBusy(false);
    }
  }

  function remove() {
    ask({
      title: "Remove the API key?",
      body: "New tests won't start until you add another key. Running tests finish.",
      confirmLabel: "Remove key",
      danger: true,
      run: async () => {
        const err = await request("/me/team/model-key", "DELETE");
        if (err) return ERRORS[err] ?? "Couldn't remove the key. Try again.";
        setEditing(true);
        router.refresh();
        return null;
      },
    });
  }

  return (
    <section className="card" id="anthropic-key" aria-labelledby="anthropic-key-title">
      <div className="card__head">
        <h2 id="anthropic-key-title">Anthropic API key</h2>
        {view.hasKey && <span className="badge badge--pass">Connected</span>}
      </div>
      <p className="card__note card__note--top">
        Detectline runs every test on this key, so Anthropic bills you directly for what the tests
        use. Create a key in the{" "}
        <a
          className="link"
          href="https://console.anthropic.com/settings/keys"
          target="_blank"
          rel="noreferrer"
        >
          Anthropic Console
        </a>
        . It&apos;s stored encrypted and never shown again.
      </p>

      {view.hasKey && !editing && (
        <div className="modelkey__row">
          <code className="modelkey__hint">{view.hint}</code>
          {view.setAt && <span className="muted">Added {date(view.setAt)}</span>}
          {view.canEdit && (
            <span className="modelkey__actions">
              <button
                type="button"
                className="btn btn--glass btn--small"
                onClick={() => setEditing(true)}
                disabled={busy}
              >
                Replace
              </button>
              <button
                type="button"
                className="btn btn--glass btn--small"
                onClick={remove}
                disabled={busy}
              >
                Remove
              </button>
            </span>
          )}
        </div>
      )}

      {editing &&
        (view.canEdit ? (
          <form className="modelkey__form" onSubmit={save}>
            <label className="sr-only" htmlFor="anthropic-key-input">
              Anthropic API key
            </label>
            <input
              id="anthropic-key-input"
              className="notes__input"
              type="password"
              autoComplete="off"
              spellCheck={false}
              placeholder="sk-ant-…"
              value={key}
              onChange={(e) => setKey(e.target.value)}
              disabled={!view.secretsEnabled}
            />
            <button
              type="submit"
              className="btn btn--dark btn--small"
              disabled={busy || !key.trim() || !view.secretsEnabled}
            >
              {busy ? "Checking…" : "Save key"}
            </button>
            {view.hasKey && (
              <button
                type="button"
                className="btn btn--glass btn--small"
                onClick={() => {
                  setKey("");
                  setEditing(false);
                }}
              >
                Cancel
              </button>
            )}
            {!view.secretsEnabled && <p className="card__note">{ERRORS.secrets_disabled}</p>}
          </form>
        ) : (
          !view.hasKey && <p className="card__note">The team&apos;s owner adds the key.</p>
        ))}
      <ErrorToast message={error} />
    </section>
  );
}
