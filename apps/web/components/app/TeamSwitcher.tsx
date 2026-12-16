"use client";

/**
 * Account menu in the sidebar: the selected account's name (personal account, or team and role);
 * clicking opens the personal account, teams and "Create a team". Switching reloads the page (everything
 * depends on the selected account: projects, tests, usage, API keys).
 */
import { useEffect, useRef, useState } from "react";
import { activateTeam } from "@/lib/team-client";
import { ROLE_LABEL, type TeamSummary } from "@/lib/team-format";
import { CreateTeamDialog } from "./CreateTeamDialog";
import { TeamMark } from "./TeamMark";

/** The line under the account in the menu: "Personal account" on a personal account, the role on a team. */
const subtitle = (t: TeamSummary) => (t.personal ? "Personal account" : ROLE_LABEL[t.role]);

export function TeamSwitcher({ active, teams }: { active: TeamSummary; teams: TeamSummary[] }) {
  const [open, setOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    const esc = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", away);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("mousedown", away);
      document.removeEventListener("keydown", esc);
    };
  }, [open]);

  async function pick(id: string) {
    if (id === active.id) {
      setOpen(false);
      return;
    }
    setBusy(id);
    // The open page (e.g. another team's project) may not exist in the new team: stay on the Team
    // page if there, otherwise go back to the overview
    const next = window.location.pathname.startsWith("/dashboard/team")
      ? "/dashboard/team"
      : "/dashboard";
    if (!(await activateTeam(id, next))) setBusy(null);
  }

  return (
    <div className={`teammenu${open ? " is-open" : ""}`} ref={root}>
      <button
        type="button"
        className="teammenu__current"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        <TeamMark name={active.name} logoUrl={active.logoUrl} />
        <span className="teammenu__text">
          <strong>{active.name}</strong>
          <span>{subtitle(active)}</span>
        </span>
        <svg className="teammenu__chev" width="14" height="14" viewBox="0 0 16 16" aria-hidden>
          <path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.5" />
        </svg>
      </button>

      {open && (
        <div className="teammenu__pop" role="menu" aria-label="Teams">
          {[
            { head: "Personal", list: teams.filter((t) => t.personal) },
            { head: "Teams", list: teams.filter((t) => !t.personal) },
          ].map(({ head, list }) => (
            <div key={head} role="group" aria-label={head}>
              <p className="teammenu__head">{head}</p>
              {list.length === 0 && (
                <p className="teammenu__empty">
                  No teams yet. A team has its own projects, keys and members.
                </p>
              )}
              {list.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={t.id === active.id}
                  className="teammenu__item"
                  disabled={busy !== null}
                  onClick={() => void pick(t.id)}
                >
                  <TeamMark name={t.name} logoUrl={t.logoUrl} size="sm" />
                  <span className="teammenu__name">{t.name}</span>
                  <span className="teammenu__role">
                    {busy === t.id ? "Switching…" : t.personal ? "" : ROLE_LABEL[t.role]}
                  </span>
                  {t.id === active.id && (
                    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden>
                      <path
                        d="M3 8.5l3 3 7-7"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.7"
                      />
                    </svg>
                  )}
                </button>
              ))}
            </div>
          ))}
          <div className="teammenu__sep" />
          <button
            type="button"
            role="menuitem"
            className="teammenu__item teammenu__create"
            onClick={() => {
              setOpen(false);
              setCreating(true);
            }}
          >
            <span className="teammenu__plus" aria-hidden>
              +
            </span>
            <span className="teammenu__name">Create a team</span>
          </button>
        </div>
      )}

      <CreateTeamDialog open={creating} onClose={() => setCreating(false)} />
    </div>
  );
}
