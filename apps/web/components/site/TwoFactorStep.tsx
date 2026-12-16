"use client";

/**
 * The second sign-in step (a Vercel-style black column): the 6-digit code from the authenticator app or
 * email, or a backup code. After the right password it slides open inside the sign-in form
 * (AuthForm); the /two-factor page shows the same (if the page is reloaded).
 * The session opens only once the code is verified. The enabled method comes from GET /api/auth/two-factor/method
 * (which reads the sign-in's signed two_factor cookie); with the email method the code is sent right away.
 */
import { ErrorToast } from "@/components/ErrorToast";
import Link from "next/link";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { authClient } from "@/lib/auth-client";
import { CodeInput } from "./CodeInput";

type Mode = "loading" | "totp" | "email" | "backup";

export function TwoFactorStep({
  next,
  onBack,
}: {
  next: string | null;
  /** "Back" inside the sign-in form (returns to the password step); otherwise a /sign-in link */
  onBack?: () => void;
}) {
  const [mode, setMode] = useState<Mode>("loading");
  const [primary, setPrimary] = useState<"totp" | "email">("totp");
  const [code, setCode] = useState("");
  const [backup, setBackup] = useState("");
  const [trust, setTrust] = useState(false);
  const [pending, setPending] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Increments on every wrong code: the boxes shake
  const [shake, setShake] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  const sentOnce = useRef(false);

  async function sendCode(again: boolean) {
    setError(null);
    setNotice(null);
    const { error } = await authClient.twoFactor.sendOtp();
    if (error) {
      // If a code was just sent (e.g. the page was reloaded) that code is still valid
      if (error.status === 429 && !again) {
        setNotice("We just emailed you a code. Didn't get it? Ask for a new one in a few seconds.");
        return;
      }
      setError(
        error.status === 429
          ? "Wait a few seconds before asking for another code."
          : error.code === "INVALID_TWO_FACTOR_COOKIE" || error.status === 401
            ? "Your sign-in timed out. Log in again."
            : "Couldn't send the code. Try again.",
      );
      return;
    }
    setNotice(again ? "We sent a new code." : null);
  }

  useEffect(() => {
    let live = true;
    fetch("/api/auth/two-factor/method", { credentials: "same-origin", cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null)
      .then((d: { method?: string } | null) => {
        if (!live) return;
        const m = d?.method === "email" ? "email" : "totp";
        setPrimary(m);
        setMode(m);
        // In React Strict Mode the effect runs twice: send the code once
        if (m === "email" && !sentOnce.current) {
          sentOnce.current = true;
          void sendCode(false);
        }
      });
    return () => {
      live = false;
    };
  }, []);

  async function verify(value: string) {
    if (pending || done) return;
    const clean = value.replace(/\s+/g, "");
    if (mode === "backup" ? clean.length < 6 : clean.length !== 6) return;
    setPending(true);
    setError(null);
    const { error } =
      mode === "totp"
        ? await authClient.twoFactor.verifyTotp({ code: clean, trustDevice: trust })
        : mode === "email"
          ? await authClient.twoFactor.verifyOtp({ code: clean, trustDevice: trust })
          : await authClient.twoFactor.verifyBackupCode({ code: clean, trustDevice: trust });
    if (error) {
      setPending(false);
      setShake((n) => n + 1);
      if (mode !== "backup") setCode("");
      setError(
        error.status === 429
          ? "Too many attempts. Wait a minute and try again."
          : error.code === "ACCOUNT_TEMPORARILY_LOCKED" ||
              error.code === "TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE"
            ? "Too many wrong codes. Wait a few minutes, then log in again."
            : error.code === "INVALID_TWO_FACTOR_COOKIE" || error.code === "UNAUTHORIZED"
              ? "Your sign-in timed out. Log in again."
              : mode === "totp"
                ? "That code didn't work. Check the time on your phone and try the newest code."
                : mode === "email"
                  ? "That code didn't work. Use the newest code we emailed you."
                  : "That backup code didn't work, or it was already used.",
      );
      return;
    }
    // The boxes turn green, then the dashboard opens a moment later
    setDone(true);
    window.setTimeout(() => window.location.assign(next ?? "/dashboard"), 450);
  }

  function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    void verify(mode === "backup" ? backup : code);
  }

  function switchMode(m: Mode) {
    setError(null);
    setNotice(null);
    setCode("");
    setBackup("");
    setMode(m);
  }

  const lede =
    mode === "loading"
      ? "One moment…"
      : mode === "totp"
        ? "Enter the 6-digit code from your authenticator app."
        : mode === "email"
          ? "We emailed you a 6-digit code. It works for 10 minutes."
          : "Enter one of the backup codes you saved when you turned on two-step verification. Each code works once.";

  return (
    <form className="vauth__form" onSubmit={onSubmit}>
      <div className="vauth__badge" aria-hidden>
        <svg
          width="22"
          height="22"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
        >
          <rect x="4" y="10" width="16" height="11" rx="2.5" />
          <path d="M8 10V7a4 4 0 0 1 8 0v3" strokeLinecap="round" />
          <circle cx="12" cy="15.5" r="1.4" fill="currentColor" stroke="none" />
        </svg>
      </div>
      <h1 className="vauth__title vauth__title--tight">Two-step verification</h1>
      <p className="vauth__lede vauth__lede--swap" key={mode}>
        {lede}
      </p>

      <div className="vauth__fields">
        {mode === "backup" ? (
          <label className="vauth__swap">
            <span className="sr-only">Backup code</span>
            <input
              className="vauth__input vauth__input--mono"
              name="code"
              value={backup}
              onChange={(e) => setBackup(e.target.value)}
              required
              autoFocus
              autoComplete="one-time-code"
              maxLength={24}
              placeholder="xxxxx-xxxxx"
              spellCheck={false}
            />
          </label>
        ) : (
          <CodeInput
            value={code}
            onChange={(v) => {
              setCode(v);
              if (error) setError(null);
            }}
            onComplete={(v) => void verify(v)}
            disabled={mode === "loading" || pending || done}
            state={done ? "done" : error ? "error" : "idle"}
            shake={shake}
            label={mode === "email" ? "Code from your email" : "Code from your authenticator app"}
          />
        )}

        <label className="vauth__check">
          <input type="checkbox" checked={trust} onChange={(e) => setTrust(e.target.checked)} />
          <span>Don&apos;t ask again on this device for 30 days</span>
        </label>

        {notice && !error && (
          <p className="vauth__notice" role="status">
            {notice}
          </p>
        )}
        <ErrorToast message={error} />

        <button
          type="submit"
          className="btn btn--dark vauth__btn"
          disabled={
            pending ||
            done ||
            mode === "loading" ||
            (mode === "backup" ? backup.trim().length < 6 : code.length !== 6)
          }
        >
          {done ? "Verified" : pending ? "Checking…" : "Verify"}
        </button>
      </div>

      <div className="vauth__alts">
        {mode === "email" && (
          <button type="button" className="vauth__link" onClick={() => void sendCode(true)}>
            Send a new code
          </button>
        )}
        {mode === "backup" ? (
          <button type="button" className="vauth__link" onClick={() => switchMode(primary)}>
            {primary === "email"
              ? "Use an email code instead"
              : "Use your authenticator app instead"}
          </button>
        ) : mode !== "loading" ? (
          <button type="button" className="vauth__link" onClick={() => switchMode("backup")}>
            Use a backup code
          </button>
        ) : null}
      </div>

      <p className="vauth__fine">
        Lost both? Email us from your account&apos;s address.{" "}
        {onBack ? (
          <button type="button" className="vauth__link vauth__link--inline" onClick={onBack}>
            Start over
          </button>
        ) : (
          <Link href={next ? `/sign-in?next=${encodeURIComponent(next)}` : "/sign-in"}>
            Start over
          </Link>
        )}
      </p>
    </form>
  );
}
