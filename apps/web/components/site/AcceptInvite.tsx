"use client";

/** Accept a team invitation: join, select the team and open the dashboard. */
import Link from "next/link";
import { useState } from "react";

const ERRORS: Record<string, string> = {
  accepted: "This invitation was already used. Each link works once.",
  revoked: "This invitation was cancelled. Ask for a new one.",
  expired: "This invitation has expired. Ask for a new one.",
  wrong_email: "This invitation was sent to a different email address.",
  email_not_verified: "Confirm your email address first, then open this link again.",
  invalid: "This invitation link isn't valid. Ask for a new one.",
};

export function AcceptInvite({ token }: { token: string }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function accept() {
    setPending(true);
    setError(null);
    const res = await fetch(`/api/invitations/${encodeURIComponent(token)}/accept`, {
      method: "POST",
      credentials: "include",
    }).catch(() => null);
    if (res?.ok) {
      window.location.assign("/dashboard");
      return;
    }
    const data = (await res?.json().catch(() => ({}))) as { error?: string } | undefined;
    setError(ERRORS[data?.error ?? ""] ?? "Something went wrong. Try again in a moment.");
    setPending(false);
  }

  return (
    <>
      {error && (
        <p className="auth-card__body" role="alert">
          {error}
        </p>
      )}
      <div className="auth-card__actions">
        <button type="button" className="btn btn--dark" onClick={accept} disabled={pending}>
          {pending ? "Joining…" : "Join the team"}
        </button>
        <Link href="/dashboard" className="btn btn--glass">
          Not now
        </Link>
      </div>
    </>
  );
}
