"use client";

/**
 * The "Delete account" card on the Settings page. First it shows what blocks deletion (other
 * members in a team you own, or a connected GitHub installation) and how to resolve it.
 * Without blockers the dialog lists what will be deleted; confirm with your email (and password, if set).
 * With two-factor on, a code is also required (from the app or sent by email), asked again for
 * every deletion even if one was entered at sign-in. Accounts with no password or 2FA (GitHub-only
 * sign-in) first sign in to GitHub again with "Confirm with GitHub"; on return
 * (?delete=1) the dialog opens by itself and the account can be deleted within 5 minutes.
 */
import { ErrorToast } from "@/components/ErrorToast";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { authClient } from "@/lib/auth-client";
import { activateTeam } from "@/lib/team-client";

export type DeletionPlan = {
  blockers: {
    teamId: string;
    teamName: string;
    reason: "has_members" | "has_installations";
  }[];
  teamsToDelete: { id: string; name: string }[];
  hasPassword: boolean;
  /** Which code is required when 2FA is on */
  twoFactor?: "code" | "email" | null;
  /** Without password and 2FA: identity is proven by signing in to GitHub again */
  reauth?: "github" | null;
  /** Whether the user signed in to GitHub again in the last few minutes */
  reauthDone?: boolean;
};

const FIX: Record<DeletionPlan["blockers"][number]["reason"], string> = {
  has_members:
    'has other members. Make one of them the owner (Team page, "Make owner"), or remove them.',
  has_installations:
    "is still connected to GitHub. Remove the Detectline app from GitHub (Projects page) first, so its repositories don't lose their tests silently.",
};

const ERRORS: Record<string, string> = {
  email_mismatch: "That isn't your account's email address.",
  password_required: "Enter your password.",
  wrong_password: "That password is incorrect.",
  two_factor_code_required: "Enter your two-step verification code.",
  wrong_code: "That code isn't right. Enter the newest code.",
  reauth_required: "It's been more than 5 minutes. Confirm with GitHub again.",
  blocked: "Something changed on one of your teams. Reload the page to see what's left to do.",
  rate_limited: "Too many attempts. Wait a few minutes and try again.",
};

export function DeleteAccount({ email, plan }: { email: string; plan: DeletionPlan | null }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [opening, setOpening] = useState<string | null>(null);
  // Email-code 2FA: whether the code was sent, seconds left before it can be resent
  const [sent, setSent] = useState(false);
  const [cooldown, setCooldown] = useState(0);
  const twoFactor = plan?.twoFactor ?? null;
  // Signing in to GitHub again is required and hasn't happened yet (or has expired)
  const [needsGithub, setNeedsGithub] = useState(plan?.reauth === "github" && !plan.reauthDone);

  async function confirmWithGithub() {
    setBusy(true);
    setError(null);
    const { error } = await authClient.signIn.social({
      provider: "github",
      // The dialog opens by itself on return
      callbackURL: "/dashboard/settings?delete=1",
      errorCallbackURL: "/dashboard/settings",
    });
    if (error) {
      setBusy(false);
      setError("Couldn't open GitHub. Try again.");
    }
  }

  // Back from GitHub: open the dialog, clean up the URL
  useEffect(() => {
    const url = new URL(window.location.href);
    if (url.searchParams.get("delete") !== "1") return;
    url.searchParams.delete("delete");
    window.history.replaceState(null, "", url.pathname + url.search + url.hash);
    if (plan && plan.blockers.length === 0) setOpen(true);
    // only when the page opens
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function sendCode() {
    setError(null);
    const res = await fetch("/api/me/step-up/code", {
      method: "POST",
      credentials: "include",
      headers: { "content-type": "application/json" },
      body: "{}",
    }).catch(() => null);
    // 429: just sent, that code is still valid
    if (res?.ok || res?.status === 429) {
      setSent(true);
      setCooldown(30);
    } else setError("Couldn't send the code. Try again.");
  }

  useEffect(() => {
    const d = dialog.current;
    if (!d) return;
    if (open && !d.open) {
      setError(null);
      d.showModal();
      if (twoFactor === "email") void sendCode();
    } else if (!open && d.open) d.close();
    // sendCode is recreated on every render; run it only when the dialog opens
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    if (cooldown <= 0) return;
    const t = setTimeout(() => setCooldown((c) => c - 1), 1000);
    return () => clearTimeout(t);
  }, [cooldown]);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const data = new FormData(e.currentTarget);
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/me/account/delete", {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          confirmEmail: String(data.get("email") ?? ""),
          password: plan?.hasPassword ? String(data.get("password") ?? "") : undefined,
          code: twoFactor ? String(data.get("code") ?? "").replace(/\s/g, "") : undefined,
        }),
      });
      if (res.ok) {
        window.location.assign("/");
        return;
      }
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      if (body.error === "reauth_required") setNeedsGithub(true);
      setError(ERRORS[body.error ?? ""] ?? "Couldn't delete your account. Try again.");
    } catch {
      setError("Couldn't reach Detectline. Check your connection and try again.");
    }
    setBusy(false);
  }

  if (!plan) {
    return (
      <section className="card card--danger">
        <h2>Delete account</h2>
        <p className="card__note">Couldn&apos;t check your teams. Reload the page to try again.</p>
      </section>
    );
  }

  const blocked = plan.blockers.length > 0;
  return (
    <section className="card card--danger">
      <h2>Delete account</h2>
      <p className="card__note card__note--top">
        Deletes your account, your sign-in methods and your team memberships. This can&apos;t be
        undone. Test runs and payments belong to the team and stay with it.
      </p>

      {blocked ? (
        <>
          <p className="deleteacct__lead">Before you can delete your account:</p>
          <ul className="deleteacct__list">
            {plan.blockers.map((b) => (
              <li key={b.teamId}>
                <strong>{b.teamName}</strong> {FIX[b.reason]}{" "}
                <button
                  type="button"
                  className="deleteacct__link"
                  disabled={opening !== null}
                  onClick={async () => {
                    setOpening(b.teamId);
                    if (!(await activateTeam(b.teamId, "/dashboard/team"))) setOpening(null);
                  }}
                >
                  {opening === b.teamId ? "Opening…" : "Open team"}
                </button>
              </li>
            ))}
          </ul>
        </>
      ) : (
        <button type="button" className="btn btn--danger btn--small" onClick={() => setOpen(true)}>
          Delete account…
        </button>
      )}

      <dialog
        ref={dialog}
        className="modal"
        aria-labelledby={titleId}
        onClose={() => setOpen(false)}
        onClick={(e) => {
          if (e.target === e.currentTarget && !busy) setOpen(false);
        }}
      >
        <form className="modal__body" onSubmit={submit}>
          <h2 id={titleId}>Delete your account?</h2>
          <div className="modal__note">
            <p>This permanently deletes:</p>
            <ul className="deleteacct__list">
              <li>your account ({email}) and every sign-in method on it</li>
              <li>your membership in every team</li>
              {plan.teamsToDelete.map((t) => (
                <li key={t.id}>
                  the team <strong>{t.name}</strong> (you&apos;re its only member and it&apos;s
                  empty)
                </li>
              ))}
            </ul>
          </div>
          <label className="modal__field">
            <span>Type your email to confirm</span>
            <input
              className="notes__input"
              name="email"
              type="email"
              required
              autoComplete="off"
              placeholder={email}
            />
          </label>
          {plan.hasPassword && (
            <label className="modal__field">
              <span>Password</span>
              <input
                className="notes__input"
                name="password"
                type="password"
                required
                autoComplete="current-password"
              />
            </label>
          )}
          {plan.reauth === "github" && (
            <div className="modal__field">
              {needsGithub ? (
                <>
                  <span>Confirm it&apos;s you</span>
                  <p className="card__note">
                    Your account has no password, so confirm with GitHub before deleting it.
                  </p>
                  <button
                    type="button"
                    className="btn btn--glass btn--small"
                    disabled={busy}
                    onClick={() => void confirmWithGithub()}
                  >
                    Confirm with GitHub
                  </button>
                </>
              ) : (
                <p className="card__note">
                  Confirmed with GitHub. You can delete your account in the next 5 minutes.
                </p>
              )}
            </div>
          )}
          {twoFactor && (
            <label className="modal__field">
              <span>
                {twoFactor === "email"
                  ? sent
                    ? "Code we emailed you"
                    : "Sending a code to your email…"
                  : "Code from your authenticator app"}
              </span>
              <input
                className="notes__input pwmodal__code"
                name="code"
                required
                inputMode="numeric"
                autoComplete="one-time-code"
                pattern="[0-9 ]{6,7}"
                maxLength={7}
                placeholder="123 456"
              />
              {twoFactor === "email" && (
                <button
                  type="button"
                  className="deleteacct__link"
                  disabled={cooldown > 0}
                  onClick={() => void sendCode()}
                >
                  {cooldown > 0 ? `Send a new code in ${cooldown}s` : "Send a new code"}
                </button>
              )}
            </label>
          )}
          <ErrorToast message={error} />
          <div className="modal__actions">
            <button
              type="button"
              className="btn btn--glass btn--small"
              disabled={busy}
              onClick={() => setOpen(false)}
            >
              Cancel
            </button>
            <button
              type="submit"
              className="btn btn--danger btn--small"
              disabled={busy || needsGithub}
            >
              {busy ? "Deleting…" : "Delete my account"}
            </button>
          </div>
        </form>
      </dialog>
    </section>
  );
}
