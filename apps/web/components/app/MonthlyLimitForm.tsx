"use client";

/** The team's monthly spending limit on the Usage page (owner). Empty means no limit. */
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { ErrorToast } from "@/components/ErrorToast";
import { usd } from "@/lib/account-format";

export function MonthlyLimitForm({
  limitUsd,
  spentUsd,
}: {
  limitUsd: number | null;
  spentUsd: number;
}) {
  const router = useRouter();
  const [value, setValue] = useState(limitUsd === null ? "" : String(limitUsd));
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const next = value.trim() === "" ? null : Number(value);
  const unchanged = next === limitUsd;

  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(null);
    setSaved(null);
    if (next !== null && (!Number.isFinite(next) || next <= 0)) {
      setError("Enter an amount above 0, or leave it empty for no limit.");
      return;
    }
    setBusy(true);
    try {
      const res = await fetch("/api/me/team/monthly-limit", {
        method: "PATCH",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ monthlyLimitUsd: next }),
      });
      if (!res.ok) throw new Error(String(res.status));
      setSaved(next === null ? "No limit." : "Saved.");
      router.refresh();
    } catch {
      setError("Couldn't save the limit. Try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="amount-form" onSubmit={save}>
      <label className="amount-form__field">
        <span>Stop starting tests after this much a month</span>
        <span className="amount-form__input">
          <span aria-hidden>$</span>
          <input
            className="notes__input"
            type="number"
            min={1}
            step={1}
            inputMode="decimal"
            placeholder="No limit"
            value={value}
            onChange={(e) => setValue(e.target.value)}
            aria-describedby="limit-hint"
          />
        </span>
      </label>
      <button type="submit" className="btn btn--glass btn--small" disabled={busy || unchanged}>
        {busy ? "Saving…" : "Save"}
      </button>
      {saved && (
        <span className="muted" role="status">
          {saved}
        </span>
      )}
      <ErrorToast message={error} />
      <p id="limit-hint" className="card__note">
        {usd(spentUsd)} of API cost this month. When a test would go over the limit it doesn&apos;t
        start, whoever approves it, and scheduled tests are skipped. Leave it empty for no limit.
      </p>
    </form>
  );
}
