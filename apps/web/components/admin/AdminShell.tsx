"use client";

/**
 * Admin panel layout: the same dark sidebar as the dashboard (AppShell's .shell/.side styles),
 * with sections in the sidebar instead of tabs. The signed-in admin and the lock button at the bottom.
 * On mobile the sidebar is a drawer opened from the menu button at the top.
 */
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";
import { Logo } from "@/components/site/Logo";

const ICONS: Record<string, ReactNode> = {
  overview: <path d="M3 3h6v8H3zM11 3h6v5h-6zM11 10h6v7h-6zM3 13h6v4H3z" />,
  usage: <path d="M3 17h14M5 14V9M9 14V5M13 14v-4M17 14V7" />,
  users: (
    <path d="M7 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM2 17c0-3 2.2-5 5-5s5 2 5 5M14 9a2.5 2.5 0 1 0 0-5M15 12c2 .4 3 2 3 5" />
  ),
  teams: <path d="M3 5h14v4H3zM3 11h14v4H3zM6 7h.01M6 13h.01" />,
  anomalies: <path d="M10 3l8 14H2zM10 8v4M10 14.5v.01" />,
  logs: <path d="M5 3h8l3 3v11H5zM8 9h5M8 12h5M8 15h3" />,
};

function Icon({ name }: { name: string }) {
  return (
    <svg
      width="20"
      height="20"
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      {ICONS[name]}
    </svg>
  );
}

export function AdminShell({
  adminKey,
  email,
  tabs,
  tab,
  children,
}: {
  adminKey: string;
  email: string;
  tabs: readonly (readonly [string, string])[];
  tab: string;
  children: ReactNode;
}) {
  const router = useRouter();
  const [drawer, setDrawer] = useState(false);
  const [locking, setLocking] = useState(false);
  useEffect(() => setDrawer(false), [tab]);
  const base = `/admin/${adminKey}`;

  async function lock() {
    setLocking(true);
    await fetch("/api/admin/lock", {
      method: "POST",
      credentials: "include",
      headers: { "content-type": "application/json", "x-admin-key": adminKey },
      body: "{}",
    }).catch(() => null);
    router.refresh();
  }

  return (
    <div className={`shell admin-shell${drawer ? " is-drawer" : ""}`}>
      <aside className="side" aria-label="Admin">
        <div className="side__top">
          <Link href={base} className="side__logo" aria-label="Admin overview">
            <Logo width={116} height={20} />
          </Link>
          <span className="admin-pill">Admin</span>
        </div>
        <nav className="side__nav">
          {tabs.map(([t, label]) => (
            <Link
              key={t}
              href={`${base}?tab=${t}`}
              className="side__item"
              aria-current={t === tab ? "page" : undefined}
            >
              <Icon name={t} />
              <span>{label}</span>
            </Link>
          ))}
        </nav>
        <div className="side__user">
          <span className="side__avatar" aria-hidden>
            {email.charAt(0).toUpperCase()}
          </span>
          <span className="side__who">
            <strong>Admin</strong>
            <span>{email}</span>
          </span>
          <button
            type="button"
            className="side__signout"
            title="Lock the panel"
            aria-label="Lock the panel"
            disabled={locking}
            onClick={() => void lock()}
          >
            <svg
              width="18"
              height="18"
              viewBox="0 0 20 20"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              aria-hidden
            >
              <path d="M5 9h10v8H5zM7 9V6a3 3 0 0 1 6 0v3" />
            </svg>
          </button>
        </div>
      </aside>
      <div className="shell__scrim" onClick={() => setDrawer(false)} aria-hidden />
      <div className="shell__main">
        <div className="mobilebar">
          <button type="button" onClick={() => setDrawer(true)} aria-label="Open menu">
            <svg
              width="20"
              height="20"
              viewBox="0 0 20 20"
              stroke="currentColor"
              strokeWidth="1.5"
              aria-hidden
            >
              <path d="M3 6h14M3 10h14M3 14h14" />
            </svg>
          </button>
          <Logo width={116} height={20} />
          <span className="admin-pill">Admin</span>
        </div>
        <main className="page admin-page">{children}</main>
      </div>
    </div>
  );
}
