"use client";

/**
 * The team's API keys on the Team page (api: routes/api-keys.ts). Tools like the CLI, CI and
 * Claude Code start tests with them. A key is shown only once, when it's created.
 */
import { ErrorToast } from "@/components/ErrorToast";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { STEP_UP_ERRORS, useConfirm } from "./ConfirmDialog";

interface Key {
  id: string;
  name: string;
  prefix: string;
  scope: "full" | "read";
  project: string | null;
  monthlyLimitUsd: number | null;
  spentThisMonthUsd: number;
  expiresAt: string | null;
  expired: boolean;
  createdAt: string;
  lastUsedAt: string | null;
}

const usd = (n: number) => `$${n.toFixed(2)}`;

const date = new Intl.DateTimeFormat("en", { month: "short", day: "numeric", year: "numeric" });

export function ApiKeys({
  canManage,
  projects,
}: {
  canManage: boolean;
  projects: { id: number; fullName: string }[];
}) {
  const [keys, setKeys] = useState<Key[] | null>(null);
  const [name, setName] = useState("");
  const [scope, setScope] = useState<"full" | "read">("full");
  const [repoId, setRepoId] = useState("");
  const [limit, setLimit] = useState("");
  const [expires, setExpires] = useState("90");
  const [created, setCreated] = useState<{ name: string; key: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const confirm = useConfirm();

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/me/team/api-keys", { credentials: "include" });
      if (!res.ok) throw new Error(String(res.status));
      setKeys(((await res.json()) as { keys: Key[] }).keys);
    } catch {
      setError("Couldn't load the API keys. Reload the page to try again.");
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // A key can start tests on the team's Anthropic key: creating one asks for verification (api: requireStepUp)
  function create(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setCopied(false);
    const keyName = name.trim();
    confirm.open({
      title: `Create the key "${keyName}"?`,
      body:
        scope === "read"
          ? "It can read projects and test results."
          : "It can start tests that run on this account's Anthropic API key.",
      confirmLabel: "Create key",
      stepUp: true,
      run: async (proof) => {
        const res = await fetch("/api/me/team/api-keys", {
          method: "POST",
          credentials: "include",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            name: keyName,
            scope,
            repoId: repoId ? Number(repoId) : null,
            monthlyLimitUsd: limit.trim() ? Number(limit) : null,
            expiresInDays: expires ? Number(expires) : null,
            ...proof,
          }),
        });
        const data = (await res.json().catch(() => ({}))) as { key?: string; error?: string };
        if (!res.ok || !data.key) {
          if (data.error && STEP_UP_ERRORS.has(data.error)) return data.error;
          if (res.status === 429) return "rate_limited";
          return data.error === "limit"
            ? "A team can have up to 10 keys. Revoke one you no longer use."
            : "Couldn't create the key. Try again.";
        }
        setCreated({ name: keyName, key: data.key });
        setName("");
        setLimit("");
        await load();
        return null;
      },
    });
  }

  function revoke(k: Key) {
    confirm.open({
      title: `Revoke "${k.name}"?`,
      body: "Anything using this key stops working right away. This can't be undone.",
      confirmLabel: "Revoke key",
      danger: true,
      run: async () => {
        const res = await fetch(`/api/me/team/api-keys/${k.id}`, {
          method: "DELETE",
          credentials: "include",
        }).catch(() => null);
        if (!res?.ok) return "Couldn't revoke the key. Try again.";
        await load();
        return null;
      },
    });
  }

  return (
    <section className="card">
      {confirm.dialog}
      <h2>API keys</h2>
      <p className="card__note card__note--top">
        Start tests from the command line, your CI or Claude Code. Tests started with a key
        don&apos;t wait for approval and run on this account&apos;s Anthropic API key, within its
        monthly limit. See <a href="/docs#api">the docs</a> for the CLI and the API.
      </p>
      <ErrorToast message={error} />
      {created && (
        <div className="apikey__new" role="status">
          <p>
            <strong>Copy the key for &ldquo;{created.name}&rdquo; now.</strong> It won&apos;t be
            shown again.
          </p>
          <div className="apikey__copy">
            <code>{created.key}</code>
            <button
              type="button"
              className="btn btn--glass btn--small"
              onClick={() => {
                void navigator.clipboard?.writeText(created.key).then(() => setCopied(true));
              }}
            >
              {copied ? "Copied" : "Copy"}
            </button>
          </div>
        </div>
      )}
      {keys !== null && keys.length > 0 && (
        <ul className="notes__list">
          {keys.map((k) => (
            <li key={k.id} className="note">
              <div className="note__text">
                <strong>{k.name}</strong> <code>{k.prefix}…</code>{" "}
                {k.expired && <span className="badge badge--fail">Expired</span>}
                {k.scope === "read" && <span className="badge badge--muted">Read only</span>}
                <span className="muted apikey__meta">
                  {k.project ? `Only ${k.project}. ` : "All projects. "}
                  {k.monthlyLimitUsd !== null
                    ? `${usd(k.spentThisMonthUsd)} of ${usd(k.monthlyLimitUsd)} this month. `
                    : k.spentThisMonthUsd > 0
                      ? `${usd(k.spentThisMonthUsd)} this month. `
                      : ""}
                  {k.expiresAt && !k.expired
                    ? `Expires ${date.format(new Date(k.expiresAt))}. `
                    : !k.expiresAt
                      ? "Doesn't expire. "
                      : ""}
                  {k.lastUsedAt
                    ? `Last used ${date.format(new Date(k.lastUsedAt))}.`
                    : "Never used."}
                </span>
              </div>
              {canManage && (
                <button
                  type="button"
                  className="btn btn--glass btn--small"
                  onClick={() => void revoke(k)}
                >
                  Revoke
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {keys !== null && keys.length === 0 && <p className="card__note">No API keys yet.</p>}
      {canManage ? (
        <form className="apikey__form" onSubmit={create}>
          <label className="sr-only" htmlFor="api-key-name">
            Key name
          </label>
          <input
            id="api-key-name"
            className="notes__input apikey__name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="What it's for, like GitHub Actions"
            maxLength={60}
          />
          <div className="apikey__options">
            <label>
              <span>Access</span>
              <select
                className="notes__select"
                value={scope}
                onChange={(e) => setScope(e.target.value as "full" | "read")}
              >
                <option value="full">Start tests and read results</option>
                <option value="read">Read results only</option>
              </select>
            </label>
            <label>
              <span>Projects</span>
              <select
                className="notes__select"
                value={repoId}
                onChange={(e) => setRepoId(e.target.value)}
              >
                <option value="">All projects</option>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.fullName}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span>Monthly limit ($)</span>
              <input
                className="notes__input"
                type="number"
                min={1}
                step={1}
                inputMode="decimal"
                placeholder="No limit"
                value={limit}
                onChange={(e) => setLimit(e.target.value)}
              />
            </label>
            <label>
              <span>Expires</span>
              <select
                className="notes__select"
                value={expires}
                onChange={(e) => setExpires(e.target.value)}
              >
                <option value="30">In 30 days</option>
                <option value="90">In 90 days</option>
                <option value="365">In a year</option>
                <option value="">Never</option>
              </select>
            </label>
          </div>
          <button
            type="submit"
            className="btn btn--dark btn--small"
            disabled={!name.trim() || (limit.trim() !== "" && !(Number(limit) > 0))}
          >
            Create key
          </button>
        </form>
      ) : (
        <p className="card__note">Only the team&apos;s owner can create and revoke keys.</p>
      )}
    </section>
  );
}
