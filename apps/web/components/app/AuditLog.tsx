"use client";

/**
 * The "Activity" card on the Team page: the team's audit log (who did what, when). Shown only to
 * owners and moderators; the api only returns it to them too (GET /me/team/audit).
 */
import { useCallback, useEffect, useState } from "react";
import { APPROVAL_POLICY_LABEL, type ApprovalPolicy } from "@/lib/team-format";

interface Entry {
  id: string;
  at: string;
  actor: string;
  action: string;
  target: string | null;
  details: Record<string, unknown> | null;
}

const usd = (n: unknown) =>
  typeof n === "number"
    ? new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(n)
    : "";

const ROLE: Record<string, string> = { owner: "owner", moderator: "moderator", member: "member" };

/** The entry's sentence (the actor is written separately): "invited ali@x.com as member". */
export function describeEntry(e: Entry): string {
  const d = e.details ?? {};
  const t = e.target ?? "someone";
  switch (e.action) {
    case "team.created":
      return `created the team${e.target ? ` "${e.target}"` : ""}`;
    case "team.updated":
      return typeof d.name === "string"
        ? `renamed the team to "${d.name}"`
        : "updated the team's description";
    case "team.logo_changed":
      return d.removed ? "removed the team logo" : "changed the team logo";
    case "member.invited":
      return `invited ${t} as ${ROLE[String(d.role)] ?? "member"}`;
    case "invitation.revoked":
      return "cancelled a pending invitation";
    case "invitation.accepted":
      return "joined the team from an invitation";
    case "member.role_changed":
      return `changed ${t}'s role from ${ROLE[String(d.from)] ?? d.from} to ${ROLE[String(d.to)] ?? d.to}`;
    case "member.removed":
      return `removed ${t} from the team`;
    case "member.left":
      return "left the team";
    case "member.limit_changed":
      return d.monthlyLimitUsd === null
        ? `removed ${t}'s monthly limit`
        : `set ${t}'s monthly limit to ${usd(d.monthlyLimitUsd)}`;
    case "owner.transferred":
      return `made ${t} the owner`;
    case "join_request.accepted":
      return `accepted ${t}'s request to join`;
    case "join_request.declined":
      return `declined ${t}'s request to join`;
    case "approval_policy.changed":
      return `changed who can approve tests to "${APPROVAL_POLICY_LABEL[d.policy as ApprovalPolicy]?.label ?? String(d.policy)}"`;
    case "two_factor.changed":
      return d.required
        ? "required two-step verification for everyone"
        : "made two-step verification optional";
    case "monthly_digest.changed":
      return d.on ? "turned on the monthly summary email" : "turned off the monthly summary email";
    case "team_limit.changed":
      return d.monthlyLimitUsd === null
        ? "removed the team's monthly spending limit"
        : `set the team's monthly spending limit to ${usd(d.monthlyLimitUsd)}`;
    case "issue.created":
      return `opened ${t} in ${String(d.tracker ?? "the issue tracker")}`;
    case "api_key.created":
      return `created the API key ${t}`;
    case "api_key.revoked":
      return `revoked the API key ${t}`;
    case "model_key.set":
      return `set the Anthropic API key (${String(d.hint ?? "…")})`;
    case "model_key.removed":
      return "removed the Anthropic API key";
    case "retention.changed":
      return d.retentionDays === null
        ? "set test details to be kept until deleted"
        : `set test details to be deleted after ${String(d.retentionDays)} days`;
    case "team.exported":
      return "downloaded the team's data";
    case "installation.linked":
      return `connected the GitHub account ${t}`;
    case "project.setting_changed":
      return `${d.change === "removed" ? "removed" : d.change === "added" ? "added" : "changed"} ${String(d.setting ?? "a setting")}${e.target ? ` on ${e.target}` : ""}`;
    case "run.approved":
      return `approved a test on ${t} (${usd(d.estimateUsd)} estimated)`;
    default:
      return e.action;
  }
}

const when = new Intl.DateTimeFormat("en", {
  month: "short",
  day: "numeric",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});

export function AuditLog() {
  const [entries, setEntries] = useState<Entry[] | null>(null);
  const [more, setMore] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);

  const load = useCallback(async (before?: string) => {
    setBusy(true);
    setError(false);
    try {
      const q = new URLSearchParams({ limit: "25", ...(before ? { before } : {}) });
      const res = await fetch(`/api/me/team/audit?${q}`, { credentials: "include" });
      if (!res.ok) throw new Error(String(res.status));
      const data = (await res.json()) as { entries: Entry[]; more: boolean };
      setEntries((prev) => (before && prev ? [...prev, ...data.entries] : data.entries));
      setMore(data.more);
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <section className="card">
      <h2>Activity</h2>
      <p className="card__note card__note--top">
        Changes to this team: members and roles, settings, project access, API keys and approved
        tests. Only the owner and moderators can see this.
      </p>
      {entries === null && !error ? <p className="card__note">Loading…</p> : null}
      {entries !== null && entries.length === 0 ? (
        <p className="card__note">Nothing yet. Changes will show up here.</p>
      ) : null}
      {entries !== null && entries.length > 0 ? (
        <ul className="audit">
          {entries.map((e) => (
            <li key={e.id} className="audit__item">
              <p className="audit__text">
                <strong>{e.actor}</strong> {describeEntry(e)}
              </p>
              <time className="audit__time" dateTime={e.at}>
                {when.format(new Date(e.at))}
              </time>
            </li>
          ))}
        </ul>
      ) : null}
      {error ? (
        <p className="twofa__error" role="alert">
          Couldn&apos;t load the activity. Try again in a moment.
        </p>
      ) : null}
      {more ? (
        <button
          type="button"
          className="btn btn--glass btn--small audit__more"
          disabled={busy}
          onClick={() => entries?.length && load(entries[entries.length - 1]!.at)}
        >
          {busy ? "Loading…" : "Show older"}
        </button>
      ) : null}
    </section>
  );
}
