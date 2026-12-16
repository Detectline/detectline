"use client";

/**
 * Forgot password: two steps.
 *   ForgotPasswordForm  enter the email, a reset link is sent (/forgot-password)
 *   ResetPasswordForm   reached from the emailed link, set a new password (/reset-password)
 *
 * The link goes to the api (/api/auth/reset-password/:token); the api checks the token and redirects
 * here with ?token=… or ?error=INVALID_TOKEN.
 */
import { ErrorToast } from "@/components/ErrorToast";
import Link from "next/link";
import { useState, type FormEvent } from "react";
import { authClient } from "@/lib/auth-client";

const TOO_MANY = "Too many attempts. Wait a few minutes and try again.";

export function ForgotPasswordForm({ email: initialEmail }: { email?: string }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sentTo, setSentTo] = useState<string | null>(null);

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const email = String(new FormData(e.currentTarget).get("email") ?? "").trim();
    setError(null);
    setPending(true);
    const { error } = await authClient.requestPasswordReset({
      email,
      redirectTo: "/reset-password",
    });
    setPending(false);
    if (error) {
      setError(error.status === 429 ? TOO_MANY : "Couldn't send the link. Try again in a moment.");
      return;
    }
    // Same screen even if the address isn't registered, so registered addresses can't be discovered
    setSentTo(email);
  }

  if (sentTo !== null) {
    return (
      <div className="form auth-card">
        <div className="auth-card__head">
          <h1>Check your inbox.</h1>
          <p>
            If there&apos;s a Detectline account for <b>{sentTo}</b>, we sent it a link to reset the
            password. The link expires in 1 hour.
          </p>
        </div>
        <p className="auth-card__switch">
          Didn&apos;t get it? Check your spam folder or{" "}
          <button type="button" className="linkish" onClick={() => setSentTo(null)}>
            try again
          </button>
          .
        </p>
      </div>
    );
  }

  return (
    <form className="form auth-card" onSubmit={onSubmit}>
      <div className="auth-card__head">
        <h1>Reset your password.</h1>
        <p>
          Enter the email you signed up with and we&apos;ll send you a link to choose a new one.
        </p>
      </div>
      <label className="field">
        <span>Work email</span>
        <input
          name="email"
          type="email"
          autoComplete="email"
          required
          defaultValue={initialEmail}
        />
      </label>
      <ErrorToast message={error} />
      <button type="submit" className="btn btn--dark auth-card__submit" disabled={pending}>
        {pending ? "Sending link…" : "Send reset link"}
      </button>
      <p className="auth-card__switch">
        Remembered it? <Link href="/sign-in">Sign in</Link>
      </p>
    </form>
  );
}

export function ResetPasswordForm({ token, invalid }: { token: string | null; invalid: boolean }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const [expired, setExpired] = useState(invalid || !token);

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const data = new FormData(e.currentTarget);
    const password = String(data.get("password") ?? "");
    if (password !== String(data.get("confirm") ?? "")) {
      setError("The two passwords don't match.");
      return;
    }
    setError(null);
    setPending(true);
    const { error } = await authClient.resetPassword({ newPassword: password, token: token! });
    setPending(false);
    if (!error) {
      setDone(true);
      return;
    }
    if (error.code === "INVALID_TOKEN") setExpired(true);
    else if (error.status === 429) setError(TOO_MANY);
    else if (error.code === "PASSWORD_TOO_SHORT") setError("Use at least 8 characters.");
    else setError("Couldn't reset your password. Try again in a moment.");
  }

  if (expired) {
    return (
      <div className="form auth-card">
        <div className="auth-card__head">
          <h1>This link has expired.</h1>
          <p>
            Reset links work once and expire after 1 hour. Ask for a new one and use the newest
            email.
          </p>
        </div>
        <Link href="/forgot-password" className="btn btn--dark auth-card__submit">
          Send a new link
        </Link>
      </div>
    );
  }

  if (done) {
    return (
      <div className="form auth-card">
        <div className="auth-card__head">
          <h1>Password changed.</h1>
          <p>Sign in with your new password. You&apos;ve been signed out on your other devices.</p>
        </div>
        <Link href="/sign-in" className="btn btn--dark auth-card__submit">
          Sign in
        </Link>
      </div>
    );
  }

  return (
    <form className="form auth-card" onSubmit={onSubmit}>
      <div className="auth-card__head">
        <h1>Choose a new password.</h1>
        <p>After this, you&apos;ll be signed out on every device.</p>
      </div>
      <label className="field">
        <span>New password</span>
        <input name="password" type="password" autoComplete="new-password" required minLength={8} />
        <small>At least 8 characters.</small>
      </label>
      <label className="field">
        <span>Repeat new password</span>
        <input name="confirm" type="password" autoComplete="new-password" required minLength={8} />
      </label>
      <ErrorToast message={error} />
      <button type="submit" className="btn btn--dark auth-card__submit" disabled={pending}>
        {pending ? "Saving…" : "Save new password"}
      </button>
    </form>
  );
}
