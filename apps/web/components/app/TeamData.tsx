"use client";

/**
 * The team's data on the Team page: how long test details are kept, and downloading all of the
 * data (api: routes/team-data.ts). Only the owner changes and downloads it.
 */
import { useEffect, useState } from "react";

const OPTIONS: { value: string; label: string }[] = [
  { value: "", label: "Keep until I delete them" },
  { value: "30", label: "30 days" },
  { value: "90", label: "90 days" },
  { value: "365", label: "1 year" },
];

export function TeamData({ isOwner, personal = false }: { isOwner: boolean; personal?: boolean }) {
  const [days, setDays] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    void fetch("/api/me/team/data", { credentials: "include" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { retentionDays: number | null } | null) =>
        setDays(d?.retentionDays ? String(d.retentionDays) : ""),
      )
      .catch(() => setDays(""));
  }, []);

  async function save(next: string) {
    setBusy(true);
    setMessage(null);
    try {
      const res = await fetch("/api/me/team/retention", {
        method: "PATCH",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ retentionDays: next ? Number(next) : null }),
      });
      if (!res.ok) throw new Error(String(res.status));
      setDays(next);
      setMessage({ ok: true, text: "Saved." });
    } catch {
      setMessage({ ok: false, text: "Couldn't save. Try again." });
    } finally {
      setBusy(false);
    }
  }

  const label = OPTIONS.find((o) => o.value === days)?.label;
  return (
    <section className="card">
      <h2>Your data</h2>
      <p className="card__note card__note--top">
        Choose how long Detectline keeps the details of finished tests: screenshots, recordings,
        steps and summaries. After that they&apos;re deleted; the test, its result and its cost stay
        in your history. Screen recordings are always deleted after 14 days.
      </p>
      {days === null ? (
        <p className="card__note">Loading…</p>
      ) : isOwner ? (
        <div className="notes__addrow notes__addrow--inline">
          <label htmlFor="retention">Keep test details for</label>
          <select
            id="retention"
            className="notes__select"
            value={days}
            disabled={busy}
            onChange={(e) => void save(e.target.value)}
          >
            {OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
          {message && (
            <span className={message.ok ? "muted" : "amount-form__error"} role="status">
              {message.text}
            </span>
          )}
        </div>
      ) : (
        <p className="card__note">
          Test details are kept: {label?.toLowerCase()}. The team&apos;s owner can change this.
        </p>
      )}
      {isOwner && (
        <>
          <p className="card__note">
            Download everything {personal ? "this account has" : "the team has"} in Detectline as
            one JSON file: {personal ? "" : "members, "}projects and their settings, notes,
            scheduled tests, every test with its API cost, and the activity log. Passwords and keys
            aren&apos;t included.
          </p>
          <a className="btn btn--glass btn--small" href="/api/me/team/export" download>
            {personal ? "Download account data" : "Download team data"}
          </a>
        </>
      )}
    </section>
  );
}
