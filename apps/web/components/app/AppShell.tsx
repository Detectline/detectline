"use client";

/**
 * App layout: a collapsible sidebar on the left (team picker; Overview, Test runs, Projects,
 * Team, Usage, GitHub, Settings), the page on the right. The collapsed state is kept in the browser.
 * On mobile the sidebar is a drawer opened from the menu button at the top.
 */
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";
import { IoSettingsSharp } from "react-icons/io5";
import { authClient } from "@/lib/auth-client";
import type { TeamSummary } from "@/lib/team-format";
import { Logo } from "@/components/site/Logo";
import { TeamSwitcher } from "./TeamSwitcher";

const ICONS: Record<string, ReactNode> = {
  overview: <path d="M3 3h6v8H3zM11 3h6v5h-6zM11 10h6v7h-6zM3 13h6v4H3z" />,
  runs: <path d="M4 5h12M4 10h12M4 15h7M15 13l2 2 3-4" />,
  usage: <path d="M4 16V10M8 16V5M12 16V8M16 16V12" />,
  projects: <path d="M5 3h8l3 3v11H5zM13 3v3h3M8 10h5M8 13h5" />,
  team: (
    <path d="M7 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM2 17c0-3 2.2-5 5-5s5 2 5 5M14 9a2.5 2.5 0 1 0 0-5M15 12c2 .4 3 2 3 5" />
  ),
  github: (
    <path d="M10 2a8 8 0 0 0-2.5 15.6c.4 0 .5-.2.5-.4v-1.5c-2.2.5-2.7-1-2.7-1-.4-.9-.9-1.2-.9-1.2-.7-.5.1-.5.1-.5.8.1 1.2.8 1.2.8.7 1.2 1.9.9 2.3.7.1-.5.3-.9.5-1.1-1.8-.2-3.6-.9-3.6-4 0-.9.3-1.6.8-2.1-.1-.2-.4-1 .1-2.1 0 0 .7-.2 2.2.8a7.6 7.6 0 0 1 4 0c1.5-1 2.2-.8 2.2-.8.4 1.1.2 1.9.1 2.1.5.6.8 1.3.8 2.1 0 3.1-1.9 3.8-3.6 4 .3.3.6.8.6 1.5v2.2c0 .2.1.5.6.4A8 8 0 0 0 10 2z" />
  ),
};

const ITEMS = [
  { href: "/dashboard", label: "Overview", icon: "overview" },
  { href: "/dashboard/runs", label: "Test runs", icon: "runs" },
  { href: "/dashboard/projects", label: "Projects", icon: "projects" },
  { href: "/dashboard/team", label: "Team", icon: "team" },
  { href: "/dashboard/usage", label: "Usage", icon: "usage" },
  { href: "/dashboard/github", label: "GitHub", icon: "github" },
  { href: "/dashboard/settings", label: "Settings", icon: "settings" },
];

function Icon({ name }: { name: string }) {
  // Settings gear from the icon set (the old drawing looked like a sun and was confused with the theme button)
  if (name === "settings") return <IoSettingsSharp size={20} aria-hidden />;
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

export function AppShell({
  user,
  team,
  children,
}: {
  user: { name: string; email: string };
  team: { active: TeamSummary; teams: TeamSummary[] } | null;
  children: ReactNode;
}) {
  const pathname = usePathname();
  const [collapsed, setCollapsed] = useState(false);
  const [drawer, setDrawer] = useState(false);

  useEffect(() => {
    try {
      setCollapsed(localStorage.getItem("dl-side-collapsed") === "1");
    } catch {
      // storage disabled: keep the default
    }
  }, []);
  useEffect(() => setDrawer(false), [pathname]);

  const toggle = () => {
    setCollapsed((c) => {
      try {
        localStorage.setItem("dl-side-collapsed", c ? "0" : "1");
      } catch {
        // ignore
      }
      return !c;
    });
  };

  const active = (href: string) =>
    href === "/dashboard" ? pathname === href : pathname.startsWith(href);

  return (
    <div className={`shell${collapsed ? " is-collapsed" : ""}${drawer ? " is-drawer" : ""}`}>
      <aside className="side" aria-label="Dashboard">
        <div className="side__top">
          <Link href="/" className="side__logo" aria-label="Detectline home">
            <Logo width={116} height={20} />
          </Link>
          <button
            type="button"
            className="side__collapse"
            onClick={toggle}
            aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
            title={collapsed ? "Expand sidebar" : "Collapse sidebar"}
          >
            <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden>
              <path
                d={collapsed ? "M6 3l5 5-5 5" : "M10 3L5 8l5 5"}
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
              />
            </svg>
          </button>
        </div>
        {team && !collapsed && <TeamSwitcher active={team.active} teams={team.teams} />}
        <nav className="side__nav">
          {ITEMS.map((item) =>
            // On a personal account the "Team" page is the account's own page (no members)
            item.icon === "team" && team?.active.personal ? { ...item, label: "Account" } : item,
          ).map((item) => (
            <Link
              key={item.href}
              href={item.href}
              className="side__item"
              aria-current={active(item.href) ? "page" : undefined}
              title={collapsed ? item.label : undefined}
            >
              <Icon name={item.icon} />
              <span>{item.label}</span>
            </Link>
          ))}
        </nav>
        <div className="side__user">
          <span className="side__avatar" aria-hidden>
            {(user.name || user.email).charAt(0).toUpperCase()}
          </span>
          <span className="side__who">
            <strong>{user.name}</strong>
            <span>{user.email}</span>
          </span>
          <button
            type="button"
            className="side__signout"
            title="Sign out"
            aria-label="Sign out"
            onClick={async () => {
              await authClient.signOut();
              window.location.assign("/");
            }}
          >
            <svg
              width="18"
              height="18"
              viewBox="0 0 20 20"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              aria-hidden
            >
              <path d="M8 4H4v12h4M13 6l4 4-4 4M17 10H8" />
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
        </div>
        <main className="page">{children}</main>
      </div>
    </div>
  );
}
