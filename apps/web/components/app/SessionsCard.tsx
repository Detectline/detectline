"use client";

/**
 * The "Active sessions" card in Settings: the account's open sessions (device, IP, last used),
 * revoked one by one or all at once, so the user can sign out other devices if a password
 * leaks. Data comes from Better Auth's list-sessions endpoint.
 */
import { ErrorToast } from "@/components/ErrorToast";
import { useCallback, useEffect, useState } from "react";
import { deviceLabel, parseUserAgent } from "@detectline/shared";
import { authClient } from "@/lib/auth-client";
import { useAskDelete } from "./ConfirmDialog";

interface SessionRow {
  id: string;
  token: string;
  ipAddress?: string | null;
  userAgent?: string | null;
  createdAt: string | Date;
  updatedAt: string | Date;
}

const when = new Intl.DateTimeFormat("en", {
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});

function ago(d: Date): string {
  const min = Math.round((Date.now() - d.getTime()) / 60_000);
  if (min < 2) return "Active now";
  if (min < 60) return `Active ${min} minutes ago`;
  const h = Math.round(min / 60);
  if (h < 24) return `Active ${h} hour${h === 1 ? "" : "s"} ago`;
  return `Last active ${when.format(d)}`;
}

/** The session must be refreshed (Better Auth requires a recent sign-in for sensitive actions). */
const STALE = "Sign in again to do this. For your safety, this needs a recent sign-in.";

export function SessionsCard() {
  const { data: current } = authClient.useSession();
  const [rows, setRows] = useState<SessionRow[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const res = await authClient.listSessions();
    if (res.error) {
      setError("Couldn't load your sessions. Refresh the page to try again.");
      return;
    }
    setRows((res.data ?? []) as SessionRow[]);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const currentId = current?.session.id;
  const others = (rows ?? []).filter((r) => r.id !== currentId);
  const ordered = [
    ...(rows ?? []).filter((r) => r.id === currentId),
    ...others.sort((a, b) => +new Date(b.updatedAt) - +new Date(a.updatedAt)),
  ];

  const askDelete = useAskDelete();

  async function revoke(row: SessionRow) {
    setBusy(row.id);
    setError(null);
    const res = await authClient.revokeSession({ token: row.token });
    setBusy(null);
    if (res.error) {
      setError(res.error.status === 403 ? STALE : "Couldn't sign out that session. Try again.");
      return;
    }
    await load();
  }

  async function revokeOthers() {
    setBusy("others");
    setError(null);
    const res = await authClient.revokeOtherSessions();
    setBusy(null);
    if (res.error) {
      setError(
        res.error.status === 403 ? STALE : "Couldn't sign out the other sessions. Try again.",
      );
      return;
    }
    await load();
  }

  return (
    <section className="card">
      <div className="card__head">
        <h2>Active sessions</h2>
        {others.length > 0 ? (
          <button
            type="button"
            className="btn btn--glass btn--small"
            disabled={busy !== null}
            onClick={() =>
              askDelete(
                "Sign out of all other devices?",
                `${others.length} other session${others.length === 1 ? " is" : "s are"} signed out right away. This device stays signed in.`,
                "Sign out others",
                revokeOthers,
              )
            }
          >
            {busy === "others" ? "Signing out…" : "Sign out other devices"}
          </button>
        ) : null}
      </div>
      <p className="card__note card__note--top">
        Devices signed in to your account. If you don&apos;t recognize one, sign it out and change
        your password.
      </p>
      {rows === null && !error ? <p className="card__note">Loading…</p> : null}
      {rows !== null ? (
        <ul className="sessions">
          {ordered.map((r) => {
            const d = parseUserAgent(r.userAgent);
            const isCurrent = r.id === currentId;
            return (
              <li key={r.id} className="sessions__item">
                <span className="sessions__icon" aria-hidden>
                  {d.mobile ? (
                    <svg viewBox="0 0 24 24" width="18" height="18">
                      <rect
                        x="7"
                        y="3"
                        width="10"
                        height="18"
                        rx="2"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.6"
                      />
                      <path
                        d="M11 18h2"
                        stroke="currentColor"
                        strokeWidth="1.6"
                        strokeLinecap="round"
                      />
                    </svg>
                  ) : (
                    <svg viewBox="0 0 24 24" width="18" height="18">
                      <rect
                        x="3"
                        y="5"
                        width="18"
                        height="12"
                        rx="2"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.6"
                      />
                      <path
                        d="M8 20h8"
                        stroke="currentColor"
                        strokeWidth="1.6"
                        strokeLinecap="round"
                      />
                    </svg>
                  )}
                </span>
                <div className="sessions__text">
                  <p className="sessions__device">
                    {deviceLabel(r.userAgent)}
                    {isCurrent ? <span className="badge badge--pass">This device</span> : null}
                  </p>
                  <p className="sessions__meta">
                    {[
                      isCurrent ? "Active now" : ago(new Date(r.updatedAt)),
                      r.ipAddress ? `IP ${r.ipAddress}` : null,
                      `Signed in ${when.format(new Date(r.createdAt))}`,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </p>
                </div>
                {!isCurrent ? (
                  <button
                    type="button"
                    className="btn btn--glass btn--small"
                    disabled={busy !== null}
                    onClick={() =>
                      askDelete(
                        "Sign out this device?",
                        "It has to sign in again to use Detectline.",
                        "Sign out",
                        () => revoke(r),
                      )
                    }
                  >
                    {busy === r.id ? "Signing out…" : "Sign out"}
                  </button>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
      <ErrorToast message={error} />
    </section>
  );
}
