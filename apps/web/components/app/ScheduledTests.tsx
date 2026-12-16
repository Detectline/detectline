"use client";

/**
 * "Scheduled tests" on the Projects page: flows that run on the live site at an interval (e.g.
 * "try checkout every 6 hours"). When a problem is found the project's notifications (Slack, email)
 * go out. They run on the team's Anthropic key, like PR tests.
 */
import { ErrorToast } from "@/components/ErrorToast";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { DEVICE_LABEL, type RunDevice } from "@detectline/shared";
import { useAskDelete } from "./ConfirmDialog";

interface Schedule {
  id: string;
  name: string;
  url: string;
  instructions: string;
  device: RunDevice;
  intervalHours: number;
  enabled: boolean;
  nextRunAt: string;
  lastRunAt: string | null;
  lastRunId: string | null;
  lastStatus: string | null;
}

const EVERY: Record<number, string> = {
  1: "Every hour",
  6: "Every 6 hours",
  12: "Every 12 hours",
  24: "Every day",
  168: "Every week",
};

const STATUS: Record<string, { label: string; tone: string }> = {
  passed: { label: "Passed", tone: "pass" },
  failed: { label: "Found problems", tone: "fail" },
  incomplete: { label: "Incomplete", tone: "muted" },
  error: { label: "Couldn't finish", tone: "muted" },
  no_key: { label: "Skipped: no Anthropic API key", tone: "fail" },
  limit: { label: "Skipped: monthly limit reached", tone: "fail" },
  blocked: { label: "Skipped: test runs are paused", tone: "fail" },
  queued: { label: "Starting", tone: "live" },
  running: { label: "Running", tone: "live" },
};

const ERRORS: Record<string, string> = {
  invalid:
    "Check the fields: a name, an https:// address and at least 10 characters of what to test.",
  url_not_allowed: "That address isn't reachable from the internet. Use your live site's address.",
  too_many: "A project can have up to 10 scheduled tests.",
  forbidden: "This request was blocked. Reload the page and try again.",
  forbidden_role: "Only the team owner and moderators can change scheduled tests.",
};

const when = new Intl.DateTimeFormat("en", {
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});

const DEVICES: RunDevice[] = ["desktop", "galaxy_s24", "pixel_10_pro", "iphone_17_pro"];

export function ScheduledTests({ repoId }: { repoId: number }) {
  const askDelete = useAskDelete();
  const router = useRouter();
  const base = `/api/me/projects/${repoId}/schedules`;
  const [items, setItems] = useState<Schedule[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  // Saved flows: to fill the form from a flow
  const [flows, setFlows] = useState<{ name: string; instructions: string }[]>([]);
  const formRef = useRef<HTMLFormElement>(null);
  useEffect(() => {
    if (!adding) return;
    void fetch(`/api/me/projects/${repoId}/flows`, { credentials: "include" })
      .then((r) => (r.ok ? r.json() : { flows: [] }))
      .then((d: { flows: { name: string; instructions: string }[] }) => setFlows(d.flows))
      .catch(() => setFlows([]));
  }, [adding, repoId]);
  function fillFromFlow(name: string) {
    const f = flows.find((x) => x.name === name);
    const form = formRef.current;
    if (!f || !form) return;
    (form.elements.namedItem("name") as HTMLInputElement).value = f.name;
    (form.elements.namedItem("instructions") as HTMLTextAreaElement).value = f.instructions;
  }

  const load = useCallback(async () => {
    const res = await fetch(base, { credentials: "include" }).catch(() => null);
    if (!res?.ok) return setError("Couldn't load scheduled tests. Reload the page to try again.");
    setItems(((await res.json()) as { schedules: Schedule[] }).schedules);
  }, [base]);

  useEffect(() => {
    void load();
  }, [load]);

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
        return false;
      }
      await load();
      router.refresh();
      return true;
    } catch {
      setError("Couldn't reach Detectline. Check your connection and try again.");
      return false;
    } finally {
      setBusy(null);
    }
  }

  async function add(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const ok = await call("add", "", "POST", {
      name: String(f.get("name") ?? ""),
      url: String(f.get("url") ?? ""),
      instructions: String(f.get("instructions") ?? ""),
      intervalHours: Number(f.get("interval") ?? 24),
      device: String(f.get("device") ?? "desktop"),
    });
    if (ok) setAdding(false);
  }

  return (
    <section className="card">
      <div className="card__head">
        <h2>Scheduled tests</h2>
        {!adding && (
          <button
            type="button"
            className="btn btn--glass btn--small"
            onClick={() => setAdding(true)}
            disabled={items !== null && items.length >= 10}
          >
            Add a scheduled test
          </button>
        )}
      </div>
      <p className="card__note card__note--top">
        Test your live site on a schedule, not just pull requests. If a test finds a problem, you
        get this project&apos;s notifications. Each run uses the team&apos;s Anthropic API key, like
        pull request tests.
      </p>

      {adding && (
        <form className="sched__form" onSubmit={add} ref={formRef}>
          {flows.length > 0 && (
            <label className="sched__wide">
              Start from a saved flow
              <select
                className="notes__select"
                defaultValue=""
                onChange={(e) => fillFromFlow(e.target.value)}
              >
                <option value="">Write a new one</option>
                {flows.map((f) => (
                  <option key={f.name} value={f.name}>
                    {f.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label>
            Name
            <input
              name="name"
              className="notes__input"
              maxLength={80}
              placeholder="Checkout"
              required
            />
          </label>
          <label>
            Live address
            <input
              name="url"
              className="notes__input"
              type="url"
              maxLength={500}
              placeholder="https://shop.example.com"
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
              placeholder="Add two products to the cart, apply the coupon SPRING10 and check the total is 10% lower. Don't place the order."
              required
            />
          </label>
          <label>
            How often
            <select name="interval" className="notes__select" defaultValue="24">
              {Object.entries(EVERY).map(([h, label]) => (
                <option key={h} value={h}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <label>
            Device
            <select name="device" className="notes__select" defaultValue="desktop">
              {DEVICES.map((d) => (
                <option key={d} value={d}>
                  {DEVICE_LABEL[d]}
                </option>
              ))}
            </select>
          </label>
          <div className="sched__actions sched__wide">
            <button type="submit" className="btn btn--dark btn--small" disabled={busy !== null}>
              {busy === "add" ? "Saving…" : "Save and run now"}
            </button>
            <button
              type="button"
              className="btn btn--glass btn--small"
              onClick={() => setAdding(false)}
            >
              Cancel
            </button>
          </div>
          <p className="card__note sched__wide">
            Tests run against your live site with real data, so describe steps that are safe to
            repeat. Use test accounts for sign-in, and don&apos;t place real orders.
          </p>
        </form>
      )}

      {items === null && !error && <p className="card__note">Loading…</p>}
      {items !== null && items.length === 0 && !adding && (
        <p className="card__note">No scheduled tests yet.</p>
      )}
      {items !== null && items.length > 0 && (
        <ul className="sched">
          {items.map((s) => {
            const st = s.lastStatus ? STATUS[s.lastStatus] : null;
            return (
              <li key={s.id} className={`sched__item${s.enabled ? "" : " is-off"}`}>
                <div className="sched__main">
                  <p className="sched__name">
                    <strong>{s.name}</strong>
                    {st && <span className={`badge badge--${st.tone}`}>{st.label}</span>}
                    {!s.enabled && <span className="badge badge--muted">Paused</span>}
                  </p>
                  <p className="sched__meta">
                    {EVERY[s.intervalHours] ?? `Every ${s.intervalHours} hours`} ·{" "}
                    {DEVICE_LABEL[s.device] ?? s.device} · {s.url}
                  </p>
                  <p className="sched__meta">
                    {s.lastRunAt ? `Last run ${when.format(new Date(s.lastRunAt))}` : "Not run yet"}
                    {s.enabled && ` · Next ${when.format(new Date(s.nextRunAt))}`}
                    {s.lastRunId && (
                      <>
                        {" · "}
                        <Link href={`/dashboard/runs/${s.lastRunId}`}>See the last run</Link>
                      </>
                    )}
                  </p>
                </div>
                <div className="sched__buttons">
                  {s.enabled && (
                    <button
                      type="button"
                      className="btn btn--glass btn--small"
                      disabled={busy !== null}
                      onClick={() => void call(`run-${s.id}`, `/${s.id}/run`, "POST")}
                    >
                      {busy === `run-${s.id}` ? "Queuing…" : "Run now"}
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn--glass btn--small"
                    disabled={busy !== null}
                    onClick={() =>
                      void call(`toggle-${s.id}`, `/${s.id}`, "PATCH", { enabled: !s.enabled })
                    }
                  >
                    {s.enabled ? "Pause" : "Resume"}
                  </button>
                  <button
                    type="button"
                    className="btn btn--glass btn--small"
                    disabled={busy !== null}
                    onClick={() =>
                      askDelete(
                        `Delete the scheduled test "${s.name}"?`,
                        "It stops running. Past results stay.",
                        "Delete",
                        () => call(`del-${s.id}`, `/${s.id}`, "DELETE"),
                      )
                    }
                  >
                    Delete
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
      <ErrorToast message={error} />
    </section>
  );
}
