"use client";

/**
 * The "Team" page: members and roles, invitations, pending invitations, the team name, deleting the
 * team. New teams are created from the team menu in the sidebar. Buttons show by permission; the real check is in the api (apps/api/src/teams/roles.ts).
 */
import { ErrorToast } from "@/components/ErrorToast";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { setTeamLogo, updateTeam } from "@/lib/team-client";
import {
  APPROVAL_POLICY_LABEL,
  PERSONAL_POLICY_LABEL,
  ROLE_LABEL,
  type ApprovalPolicy,
  type MembersView,
  type TeamRole,
} from "@/lib/team-format";
import { LogoPicker } from "./LogoPicker";
import { request, STEP_UP_ERRORS, useConfirm } from "./ConfirmDialog";

const ERRORS: Record<string, string> = {
  already_member: "That person is already on the team.",
  forbidden_role: "Your role in this team can't do that.",
  forbidden: "This request was blocked. Reload the page and try again.",
  has_installations:
    "Disconnect this team's GitHub installations first: projects and runs depend on them.",
  not_found: "That item no longer exists. The page has been refreshed.",
  rate_limited: "Too many invitations in a short time. Try again in a while.",
  validation: "Check the fields and try again.",
  two_factor_code_required: "Enter the 6-digit code.",
  wrong_code: "That code isn't right. Enter the newest code.",
  wait: "Wait a few seconds before asking for another code.",
  not_email_method: "Refresh the page and try again.",
  password_required: "Enter your password.",
  wrong_password: "That password isn't right.",
  target_needs_two_factor:
    "This team requires two-step verification. Ask them to turn it on in Settings first, then make them owner.",
  owner_needs_two_factor:
    "Turn on two-step verification for your own account in Settings first, then require it for the team.",
};

const usd = (n: number) =>
  new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(n);

const when = (iso: string) =>
  new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric" }).format(
    new Date(iso),
  );

/** Monthly limit on the row: amount and Save; left empty, the limit is removed. */
function LimitForm({
  id,
  name,
  value,
  busy,
  onSave,
}: {
  id: string;
  name: string;
  value: number | null;
  busy: boolean;
  onSave: (monthlyLimitUsd: number | null) => Promise<void>;
}) {
  const [text, setText] = useState(value === null ? "" : String(value));
  const parsed = text.trim() === "" ? null : Number(text);
  const valid = parsed === null || (Number.isFinite(parsed) && parsed > 0 && parsed <= 100_000);
  const changed = parsed !== value;
  return (
    <form
      className="team-limit"
      onSubmit={(e) => {
        e.preventDefault();
        if (valid && changed) void onSave(parsed);
      }}
    >
      <label className="sr-only" htmlFor={`limit-${id}`}>
        Monthly limit for {name} (USD)
      </label>
      <input
        id={`limit-${id}`}
        className="notes__input"
        type="number"
        inputMode="decimal"
        min={1}
        step="1"
        placeholder="No limit"
        value={text}
        onChange={(e) => setText(e.target.value)}
      />
      <button
        type="submit"
        className="btn btn--glass btn--small"
        disabled={busy || !valid || !changed}
      >
        Save
      </button>
    </form>
  );
}

/**
 * Team profile (owner): logo, name and description. A picked logo uploads right away; name and
 * description are saved with Save.
 */
function TeamProfile({ team }: { team: MembersView["team"] }) {
  const router = useRouter();
  const [name, setName] = useState(team.name);
  const [description, setDescription] = useState(team.description ?? "");
  const [logo, setLogo] = useState<string | null>(team.logoUrl);
  const [busy, setBusy] = useState<"logo" | "save" | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const changed = name.trim() !== team.name || description.trim() !== (team.description ?? "");

  async function changeLogo(dataUrl: string | null) {
    setBusy("logo");
    setMessage(null);
    const err = await setTeamLogo(dataUrl);
    setBusy(null);
    if (err) {
      setMessage({ ok: false, text: err });
      return;
    }
    setLogo(dataUrl);
    // Refresh the logo in the menu and header too
    router.refresh();
  }

  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setBusy("save");
    setMessage(null);
    const err = await updateTeam(name.trim(), description.trim());
    setBusy(null);
    if (err) {
      setMessage({ ok: false, text: err });
      return;
    }
    setMessage({ ok: true, text: "Saved." });
    router.refresh();
  }

  return (
    <section className="card">
      <h2>Team profile</h2>
      <p className="card__note card__note--top">
        Everyone on the team sees the logo, name and description in the team menu and on this page.
      </p>
      <form className="teamprofile" onSubmit={save}>
        <LogoPicker
          name={name}
          value={logo}
          onChange={(v) => void changeLogo(v)}
          disabled={busy !== null}
        />
        <label className="teamprofile__field">
          <span>Name</span>
          <input
            className="notes__input"
            name="name"
            required
            maxLength={80}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <label className="teamprofile__field">
          <span>Description</span>
          <textarea
            className="notes__input modal__textarea"
            name="description"
            maxLength={280}
            rows={3}
            placeholder="What this team works on"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
          />
        </label>
        <div className="teamprofile__actions">
          {message && (
            <span className={message.ok ? "muted" : "logopick__error"} role="status">
              {message.text}
            </span>
          )}
          <button
            type="submit"
            className="btn btn--dark btn--small"
            disabled={busy !== null || !changed || !name.trim()}
          >
            {busy === "save" ? "Saving…" : "Save"}
          </button>
        </div>
      </form>
    </section>
  );
}

export function TeamManager({ view }: { view: MembersView }) {
  const router = useRouter();
  const { permissions: can, me } = view;
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [invite, setInvite] = useState<{ email: string; url: string } | null>(null);

  async function call(key: string, path: string, method: string, body?: unknown) {
    setBusy(key);
    setError(null);
    try {
      const res = await fetch(`/api${path}`, {
        method,
        credentials: "include",
        headers: body ? { "content-type": "application/json" } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
      const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) {
        setError(ERRORS[String(data.error ?? "")] ?? "Something went wrong. Try again.");
        if (res.status === 404) router.refresh();
        return null;
      }
      return data;
    } catch {
      setError("Couldn't reach Detectline. Check your connection and try again.");
      return null;
    } finally {
      setBusy(null);
    }
  }

  const confirm = useConfirm();
  // Personal account: no members, invitations, roles, 2FA requirement or deletion; only two approval options
  const personal = view.team.personal === true;
  const policies = (Object.keys(APPROVAL_POLICY_LABEL) as ApprovalPolicy[]).filter(
    (p) => !personal || p !== "request",
  );
  const policyLabel = (p: ApprovalPolicy) =>
    personal ? PERSONAL_POLICY_LABEL[p] : APPROVAL_POLICY_LABEL[p];
  /** Action in the confirmation dialog: errors become text; verification errors stay in the dialog itself */
  async function act(path: string, method: string, body?: unknown): Promise<string | null> {
    const err = await request(path, method, body);
    if (!err) return null;
    if (STEP_UP_ERRORS.has(err)) return err;
    if (err === "not_found") router.refresh();
    return ERRORS[err] ?? "Something went wrong. Try again.";
  }

  async function sendInvite(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    const email = String(form.get("email") ?? "").trim();
    const role = String(form.get("role") ?? "member");
    const data = await call("invite", "/me/team/invitations", "POST", { email, role });
    if (data?.url) {
      setInvite({ email, url: String(data.url) });
      (e.target as HTMLFormElement).reset();
      router.refresh();
    }
  }

  function removeMember(userId: string, self: boolean, name: string) {
    confirm.open(
      self
        ? {
            title: `Leave ${view.team.name}?`,
            body: "You'll lose access to its projects and runs. Someone on the team has to invite you again to come back.",
            confirmLabel: "Leave team",
            danger: true,
            run: async () => {
              const err = await act(`/me/team/members/${encodeURIComponent(userId)}`, "DELETE");
              if (!err) window.location.assign("/dashboard");
              return err;
            },
          }
        : {
            title: `Remove ${name}?`,
            body: `${name} loses access to ${view.team.name}'s projects and runs right away.`,
            confirmLabel: "Remove",
            danger: true,
            stepUp: true,
            run: async (proof) => {
              const err = await act(
                `/me/team/members/${encodeURIComponent(userId)}`,
                "DELETE",
                proof,
              );
              if (!err) router.refresh();
              return err;
            },
          },
    );
  }

  function changeRole(userId: string, name: string, role: TeamRole) {
    confirm.open({
      title: `Make ${name} a ${ROLE_LABEL[role].toLowerCase()}?`,
      body:
        role === "moderator"
          ? "Moderators can invite and remove members and change project settings."
          : "Members can see usage and runs, run tests and mark false alarms.",
      confirmLabel: "Change role",
      stepUp: true,
      run: async (proof) => {
        const err = await act(`/me/team/members/${encodeURIComponent(userId)}`, "PATCH", {
          role,
          ...proof,
        });
        if (!err) router.refresh();
        return err;
      },
    });
  }

  // Ownership transfer: a confirmation dialog that requires verification (api: teams/step-up.ts)
  function transferOwnership(userId: string, name: string) {
    confirm.open({
      title: `Make ${name} the owner?`,
      body: "They'll control the API key, spending limits, roles and the GitHub connection, and you'll become a moderator. Only they can undo this.",
      confirmLabel: "Make owner",
      danger: true,
      stepUp: true,
      run: async (proof) => {
        const err = await act("/me/team/transfer", "POST", { userId, ...proof });
        if (!err) router.refresh();
        return err;
      },
    });
  }

  function deleteTeam() {
    confirm.open({
      title: `Delete ${view.team.name}?`,
      body: "Its projects, runs, notes and audit log are deleted. This can't be undone.",
      confirmLabel: "Delete team",
      danger: true,
      stepUp: true,
      run: async (proof) => {
        const err = await act("/me/team", "DELETE", proof);
        if (!err) window.location.assign("/dashboard");
        return err;
      },
    });
  }

  return (
    <>
      <ErrorToast message={error} />

      {confirm.dialog}

      {!personal && (
        <section className="card">
          <div className="card__head">
            <h2>Members</h2>
          </div>
          <div className="table-wrap">
            <table className="dtable">
              <thead>
                <tr>
                  <th scope="col">Name</th>
                  <th scope="col">GitHub</th>
                  <th scope="col">Role</th>
                  <th scope="col">This month</th>
                  <th scope="col">Monthly limit</th>
                  <th scope="col">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {view.members.map((m) => {
                  const self = m.userId === me.userId;
                  return (
                    <tr key={m.userId}>
                      <td>
                        <strong>{m.name || m.email}</strong>
                        {self && <span className="muted"> (you)</span>}
                        <br />
                        <span className="muted">{m.email}</span>
                        {m.twoFactor === false && (
                          <>
                            <br />
                            <span
                              className={`badge badge--${view.requireTwoFactor ? "fail" : "muted"}`}
                            >
                              No two-step verification
                            </span>
                          </>
                        )}
                      </td>
                      <td className={m.githubLogin ? undefined : "muted"}>
                        {m.githubLogin ? `@${m.githubLogin}` : "Not connected"}
                      </td>
                      <td>
                        {m.canChangeRole && can.changeRoles ? (
                          <select
                            className="notes__select"
                            value={m.role}
                            disabled={busy === `role:${m.userId}`}
                            onChange={(e) =>
                              changeRole(m.userId, m.name || m.email, e.target.value as TeamRole)
                            }
                            aria-label={`Role of ${m.name || m.email}`}
                          >
                            <option value="moderator">Moderator</option>
                            <option value="member">Member</option>
                          </select>
                        ) : (
                          ROLE_LABEL[m.role]
                        )}
                      </td>
                      <td className={m.spentThisMonthUsd === null ? "muted" : undefined}>
                        {m.spentThisMonthUsd === null ? "–" : usd(m.spentThisMonthUsd)}
                      </td>
                      <td>
                        {m.canSetLimit ? (
                          <LimitForm
                            id={m.userId}
                            name={m.name || m.email}
                            value={m.monthlyLimitUsd}
                            busy={busy === `limit:${m.userId}`}
                            onSave={async (monthlyLimitUsd) => {
                              if (
                                await call(
                                  `limit:${m.userId}`,
                                  `/me/team/members/${encodeURIComponent(m.userId)}/limit`,
                                  "PATCH",
                                  { monthlyLimitUsd },
                                )
                              )
                                router.refresh();
                            }}
                          />
                        ) : m.role === "owner" ? (
                          <span className="muted">No limit</span>
                        ) : m.monthlyLimitUsd !== null ? (
                          usd(m.monthlyLimitUsd)
                        ) : (
                          <span className="muted">
                            {m.spentThisMonthUsd === null ? "–" : "No limit"}
                          </span>
                        )}
                      </td>
                      <td>
                        <div className="members__actions">
                          {me.role === "owner" && !self && (
                            <button
                              type="button"
                              className="btn btn--glass btn--small"
                              onClick={() => transferOwnership(m.userId, m.name || m.email)}
                            >
                              Make owner
                            </button>
                          )}
                          {m.canRemove && (
                            <button
                              type="button"
                              className="btn btn--glass btn--small"
                              disabled={busy === `remove:${m.userId}`}
                              onClick={() => removeMember(m.userId, self, m.name || m.email)}
                            >
                              {self ? "Leave team" : "Remove"}
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <p className="card__note">
            Owner: Anthropic key, spending limits, roles, GitHub connection, deleting the team.
            Moderators: inviting and removing members, project settings. Members: see usage and
            runs, run tests and mark false alarms. Members are recognized on pull requests by the
            GitHub account they connect in Settings. A monthly limit caps the tests someone can
            approve each month (Istanbul time); above it, a moderator or the owner has to approve.
          </p>
        </section>
      )}

      <section className="card">
        <h2>Who can approve tests</h2>
        <p className="card__note card__note--top">
          {personal
            ? "Approving a test on a pull request runs it on your Anthropic key. Everyone also needs write access to the repository."
            : "Approving a test on a pull request runs it on this team's Anthropic key. Everyone also needs write access to the repository."}
        </p>
        {can.changeApprovalPolicy ? (
          <div className="notes__addrow">
            <label className="sr-only" htmlFor="approval-policy">
              Who can approve tests
            </label>
            <select
              id="approval-policy"
              className="notes__select"
              value={
                personal && view.approvalPolicy === "request" ? "members" : view.approvalPolicy
              }
              disabled={busy === "policy"}
              onChange={(e) => {
                const policy = e.target.value as ApprovalPolicy;
                confirm.open({
                  title: "Change who can approve tests?",
                  body: policyLabel(policy).note,
                  confirmLabel: `Use "${policyLabel(policy).label}"`,
                  run: async () => {
                    const err = await act("/me/team/approval-policy", "PATCH", { policy });
                    if (!err) router.refresh();
                    return err;
                  },
                });
              }}
            >
              {policies.map((p) => (
                <option key={p} value={p}>
                  {policyLabel(p).label}
                </option>
              ))}
            </select>
            {busy === "policy" && <span className="muted">Saving…</span>}
          </div>
        ) : (
          <p className="access__saved">
            <strong>{policyLabel(view.approvalPolicy).label}</strong>
          </p>
        )}
        <p className="card__note">
          {policyLabel(view.approvalPolicy).note}
          {!can.changeApprovalPolicy && " Only the owner can change this."}
        </p>
      </section>

      {!personal && (
        <section className="card">
          <div className="card__head">
            <h2>Two-step verification</h2>
            <span className={`badge badge--${view.requireTwoFactor ? "pass" : "muted"}`}>
              {view.requireTwoFactor ? "Required" : "Optional"}
            </span>
          </div>
          <p className="card__note card__note--top">
            When required, members who haven&apos;t turned on two-step verification can&apos;t see
            this team&apos;s tests or projects until they do. Members who only sign in with GitHub
            count as protected by GitHub&apos;s own verification.
          </p>
          {can.changeSecurityPolicy ? (
            <label className="notes__addrow">
              <input
                type="checkbox"
                checked={view.requireTwoFactor}
                disabled={busy === "security"}
                onChange={(e) => {
                  const requireTwoFactor = e.target.checked;
                  const missing = view.members.filter((m) => m.twoFactor === false).length;
                  confirm.open(
                    requireTwoFactor
                      ? {
                          title: "Require two-step verification?",
                          body: missing
                            ? `${missing} member(s) haven't turned it on yet. They can't use this team until they do.`
                            : "Everyone on the team already uses it. New members will have to turn it on before they can use the team.",
                          confirmLabel: "Require it",
                          run: async () => {
                            const err = await act("/me/team/security", "PATCH", {
                              requireTwoFactor,
                            });
                            if (!err) router.refresh();
                            return err;
                          },
                        }
                      : {
                          title: "Stop requiring two-step verification?",
                          body: "Members without it can use the team again. A stolen password would be enough to get into their account.",
                          confirmLabel: "Stop requiring",
                          danger: true,
                          stepUp: true,
                          run: async (proof) => {
                            const err = await act("/me/team/security", "PATCH", {
                              requireTwoFactor,
                              ...proof,
                            });
                            if (!err) router.refresh();
                            return err;
                          },
                        },
                  );
                }}
              />{" "}
              Require two-step verification for everyone on this team
            </label>
          ) : (
            <p className="card__note">Only the owner can change this.</p>
          )}
          {can.changeSecurityPolicy &&
            !view.requireTwoFactor &&
            view.members.some((m) => m.twoFactor === false) && (
              <p className="card__note">
                {view.members.filter((m) => m.twoFactor === false).length} member(s) haven&apos;t
                turned it on yet. They&apos;ll be asked to before they can use the team again.
              </p>
            )}
        </section>
      )}

      {can.manageSpending && (
        <section className="card">
          <h2>Monthly summary</h2>
          <p className="card__note card__note--top">
            On the first day of each month, {personal ? "you get" : "the owner gets"} an email with
            last month&apos;s tested pull requests, problems found and API cost. Months without
            tests are skipped.
          </p>
          <label className="notes__addrow">
            <input
              type="checkbox"
              checked={view.monthlyDigest}
              disabled={busy === "digest"}
              onChange={async (e) => {
                if (
                  await call("digest", "/me/team/digest", "PATCH", {
                    monthlyDigest: e.target.checked,
                  })
                )
                  router.refresh();
              }}
            />{" "}
            Send me the monthly summary
          </label>
        </section>
      )}

      {view.joinRequests.length > 0 && (
        <section className="card">
          <h2>Join requests</h2>
          <p className="card__note card__note--top">
            These people tried to approve a test on a pull request but aren&apos;t on the team yet.
          </p>
          <div className="table-wrap">
            <table className="dtable">
              <thead>
                <tr>
                  <th scope="col">Person</th>
                  <th scope="col">Pull request</th>
                  <th scope="col">Asked</th>
                  <th scope="col">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {view.joinRequests.map((r) => (
                  <tr key={r.id}>
                    <td>
                      <strong>{r.name || r.email}</strong>
                      {r.githubLogin && <span className="muted"> · @{r.githubLogin}</span>}
                      <br />
                      <span className="muted">{r.email}</span>
                    </td>
                    <td>
                      {r.repoFullName && r.prNumber ? (
                        <a
                          className="link"
                          href={`https://github.com/${r.repoFullName}/pull/${r.prNumber}`}
                        >
                          {r.repoFullName}#{r.prNumber}
                        </a>
                      ) : (
                        "–"
                      )}
                    </td>
                    <td className="muted">{when(r.createdAt)}</td>
                    <td>
                      <div className="team-actions">
                        <button
                          type="button"
                          className="btn btn--dark btn--small"
                          disabled={busy === `jr:${r.id}`}
                          onClick={async () => {
                            if (
                              await call(
                                `jr:${r.id}`,
                                `/me/team/join-requests/${r.id}/accept`,
                                "POST",
                              )
                            )
                              router.refresh();
                          }}
                        >
                          Add as member
                        </button>
                        <button
                          type="button"
                          className="btn btn--glass btn--small"
                          disabled={busy === `jr:${r.id}`}
                          onClick={async () => {
                            if (
                              await call(
                                `jr:${r.id}`,
                                `/me/team/join-requests/${r.id}/decline`,
                                "POST",
                              )
                            )
                              router.refresh();
                          }}
                        >
                          Decline
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {can.invite && (
        <section className="card">
          <h2>Invite someone</h2>
          <p className="card__note card__note--top">
            They get an email with a link that works once, only for that address, for 7 days.
          </p>
          <form className="notes__addrow" onSubmit={sendInvite}>
            <label className="sr-only" htmlFor="invite-email">
              Email
            </label>
            <input
              id="invite-email"
              className="notes__input"
              name="email"
              type="email"
              required
              maxLength={200}
              placeholder="name@company.com"
            />
            <label className="sr-only" htmlFor="invite-role">
              Role
            </label>
            <select id="invite-role" className="notes__select" name="role" defaultValue="member">
              {can.invitableRoles.map((r) => (
                <option key={r} value={r}>
                  {ROLE_LABEL[r]}
                </option>
              ))}
            </select>
            <button type="submit" className="btn btn--dark btn--small" disabled={busy === "invite"}>
              Send invitation
            </button>
          </form>
          {invite && (
            <div role="status">
              <p className="notice notice--ok">
                Invitation sent to {invite.email}. You can also share the link yourself.
              </p>
              <div className="notes__addrow">
                <label className="sr-only" htmlFor="invite-link">
                  Invitation link
                </label>
                <input
                  id="invite-link"
                  className="notes__input team-link"
                  readOnly
                  value={invite.url}
                  onFocus={(e) => e.currentTarget.select()}
                />
                <button
                  type="button"
                  className="btn btn--glass btn--small"
                  onClick={() => void navigator.clipboard?.writeText(invite.url)}
                >
                  Copy
                </button>
              </div>
            </div>
          )}
          {view.invitations.length > 0 && (
            <div className="table-wrap team-pending">
              <table className="dtable">
                <thead>
                  <tr>
                    <th scope="col">Pending invitation</th>
                    <th scope="col">Role</th>
                    <th scope="col">Expires</th>
                    <th scope="col">
                      <span className="sr-only">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {view.invitations.map((i) => (
                    <tr key={i.id}>
                      <td>
                        {i.email}
                        {i.invitedBy && <span className="muted"> · invited by {i.invitedBy}</span>}
                      </td>
                      <td>{ROLE_LABEL[i.role]}</td>
                      <td className="muted">{when(i.expiresAt)}</td>
                      <td>
                        <button
                          type="button"
                          className="btn btn--glass btn--small"
                          onClick={() =>
                            confirm.open({
                              title: `Revoke the invitation for ${i.email}?`,
                              body: "The invitation link stops working. You can invite them again later.",
                              confirmLabel: "Revoke",
                              danger: true,
                              run: async () => {
                                const err = await act(`/me/team/invitations/${i.id}`, "DELETE");
                                if (!err) router.refresh();
                                return err;
                              },
                            })
                          }
                        >
                          Revoke
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {can.renameTeam && <TeamProfile team={view.team} />}

      {can.deleteTeam && (
        <section className="card card--row">
          <div>
            <h2>Delete team</h2>
            <p className="card__note">Only possible when the team has no GitHub installation.</p>
          </div>
          <button type="button" className="btn btn--glass" onClick={deleteTeam}>
            Delete team
          </button>
        </section>
      )}
    </>
  );
}
