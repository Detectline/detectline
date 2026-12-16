"use client";

/**
 * The "Password" card in Settings. The current password isn't asked; the change is confirmed with an emailed code.
 *
 * The dialog has three steps: code → new password (twice) → done. Steps slide sideways and the dialog
 * height eases to the new step (no transition with reduced motion).
 * The flow lives in the api: /me/password/code, /me/password/verify, /me/password (password-change.ts).
 * GitHub-only accounts set their first password from the same dialog.
 */
import { ErrorToast } from "@/components/ErrorToast";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";

const MIN = 8;
const MAX = 128;
const RESEND_AFTER = 30;

type Step = "code" | "password" | "done";
const ORDER: Step[] = ["code", "password", "done"];

async function post<T>(path: string, body?: unknown): Promise<{ status: number; data: T | null }> {
  try {
    const res = await fetch(`/api/me/password${path}`, {
      method: "POST",
      credentials: "include",
      headers: body ? { "content-type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: (await res.json().catch(() => null)) as T | null };
  } catch {
    return { status: 0, data: null };
  }
}

export function PasswordCard({ hasPassword, email }: { hasPassword: boolean; email: string }) {
  const [open, setOpen] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const action = hasPassword ? "Change password" : "Set a password";

  return (
    <section className="card">
      <div className="card__head">
        <h2>Password</h2>
      </div>
      <div className="password-card__row">
        <p className="card__note">
          {hasPassword
            ? "We'll email you a code to confirm it's you. You won't need your current password."
            : "You sign in with GitHub. Set a password to also sign in with your email address."}
        </p>
        <button
          type="button"
          className="btn btn--glass btn--small"
          onClick={() => {
            setDone(null);
            setOpen(true);
          }}
        >
          {action}
        </button>
      </div>
      {done && (
        <p className="twofa__notice" role="status">
          {done}
        </p>
      )}
      <PasswordDialog
        open={open}
        email={email}
        title={action}
        onClose={() => setOpen(false)}
        onChanged={(msg) => setDone(msg)}
      />
    </section>
  );
}

function PasswordDialog({
  open,
  email,
  title,
  onClose,
  onChanged,
}: {
  open: boolean;
  email: string;
  title: string;
  onClose: () => void;
  onChanged: (message: string) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const panels = useRef<Record<Step, HTMLDivElement | null>>({
    code: null,
    password: null,
    done: null,
  });
  const codeInput = useRef<HTMLInputElement>(null);
  const passwordInput = useRef<HTMLInputElement>(null);
  const titleId = useId();

  const [step, setStep] = useState<Step>("code");
  const [code, setCode] = useState("");
  const [grant, setGrant] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [cooldown, setCooldown] = useState(0);
  const [result, setResult] = useState("");

  const sendCode = useCallback(async () => {
    setError(null);
    setBusy(true);
    const r = await post<{ email?: string }>("/code");
    setBusy(false);
    if (r.status === 200) {
      setSentTo(r.data?.email ?? email);
      setCooldown(RESEND_AFTER);
    } else if (r.status === 429) {
      // Just sent: that code is still valid
      setSentTo(email);
      setCooldown((c) => c || RESEND_AFTER);
    } else if (r.status === 401) {
      setError("Your session ended. Sign in again to change your password.");
    } else {
      setError("Couldn't send the code. Try again.");
    }
    codeInput.current?.focus();
  }, [email]);

  // Reset on open and send the code
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) {
      setStep("code");
      setCode("");
      setGrant(null);
      setError(null);
      setSentTo(null);
      setResult("");
      d.showModal();
      void sendCode();
    } else if (!open && d.open) d.close();
  }, [open, sendCode]);

  // Resend countdown
  useEffect(() => {
    if (!open || cooldown <= 0) return;
    const t = setTimeout(() => setCooldown((c) => c - 1), 1000);
    return () => clearTimeout(t);
  }, [open, cooldown]);

  // The dialog height follows the active step's height
  useLayoutEffect(() => {
    const v = viewport.current;
    const p = panels.current[step];
    if (!v || !p) return;
    const fit = () => (v.style.height = `${p.offsetHeight}px`);
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(p);
    return () => ro.disconnect();
  }, [step, open]);

  // Focus the step's field when the step changes (without breaking the slide before it ends)
  useEffect(() => {
    if (step !== "password") return;
    const t = setTimeout(() => passwordInput.current?.focus({ preventScroll: true }), 120);
    return () => clearTimeout(t);
  }, [step]);

  async function verify(value: string) {
    if (busy || value.length !== 6) return;
    setError(null);
    setBusy(true);
    const r = await post<{ grant?: string; error?: string }>("/verify", { code: value });
    setBusy(false);
    if (r.status === 200 && r.data?.grant) {
      setGrant(r.data.grant);
      setStep("password");
      return;
    }
    setCode("");
    setError(
      r.data?.error === "expired"
        ? "This code has expired. Send a new code."
        : r.status === 429
          ? "Too many attempts. Wait a few minutes and try again."
          : r.data?.error === "wrong"
            ? "That code isn't right. Check the email and try again."
            : "Couldn't check the code. Try again.",
    );
    codeInput.current?.focus();
  }

  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const data = new FormData(e.currentTarget);
    const newPassword = String(data.get("password") ?? "");
    const confirm = String(data.get("confirm") ?? "");
    const revokeOtherSessions = data.get("signout") === "on";
    setError(null);
    if (newPassword.length < MIN) return setError(`Use at least ${MIN} characters.`);
    if (newPassword.length > MAX) return setError(`Use at most ${MAX} characters.`);
    if (newPassword !== confirm) return setError("The passwords don't match.");
    setBusy(true);
    const r = await post<{ ok?: boolean; error?: string }>("", {
      grant,
      newPassword,
      revokeOtherSessions,
    });
    setBusy(false);
    if (r.status === 200 && r.data?.ok) {
      const msg = revokeOtherSessions
        ? "Password changed. Your other devices were signed out."
        : "Password changed.";
      setResult(msg);
      onChanged(msg);
      setStep("done");
      return;
    }
    if (r.data?.error === "bad_grant") {
      // The permission expired or was used: start again from the code
      setGrant(null);
      setCode("");
      setStep("code");
      setError("Your confirmation expired. Send a new code to start again.");
      setCooldown(0);
      return;
    }
    setError(
      r.data?.error === "too_short"
        ? `Use at least ${MIN} characters.`
        : r.data?.error === "too_long"
          ? `Use at most ${MAX} characters.`
          : r.status === 429
            ? "Too many attempts. Wait a few minutes and try again."
            : "Couldn't change your password. Try again.",
    );
  }

  const pos = (s: Step) => {
    const d = ORDER.indexOf(s) - ORDER.indexOf(step);
    return d === 0 ? "is-active" : d < 0 ? "is-before" : "is-after";
  };

  return (
    <dialog
      ref={ref}
      className="modal pwmodal"
      aria-labelledby={titleId}
      onClose={onClose}
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      <div className="pwmodal__viewport" ref={viewport}>
        {/* 1. Code */}
        <div
          className={`pwmodal__panel ${pos("code")}`}
          ref={(el) => {
            panels.current.code = el;
          }}
          inert={step !== "code"}
        >
          <form
            className="modal__body"
            onSubmit={(e) => {
              e.preventDefault();
              void verify(code);
            }}
          >
            <h2 id={titleId}>{title}</h2>
            <p className="modal__note">
              {sentTo ? (
                <>
                  We sent a 6-digit code to <strong>{sentTo}</strong>. Enter it to continue.
                </>
              ) : (
                <>Sending a code to {email}…</>
              )}
            </p>
            <label className="modal__field">
              <span className="sr-only">Code</span>
              <input
                ref={codeInput}
                className="notes__input pwmodal__code"
                inputMode="numeric"
                autoComplete="one-time-code"
                pattern="[0-9]*"
                maxLength={6}
                placeholder="000000"
                value={code}
                disabled={busy && !sentTo}
                aria-invalid={Boolean(error) || undefined}
                onChange={(e) => {
                  const v = e.target.value.replace(/\D/g, "").slice(0, 6);
                  setCode(v);
                  if (error) setError(null);
                  if (v.length === 6) void verify(v);
                }}
              />
            </label>
            <ErrorToast message={step === "code" && error} />
            <div className="pwmodal__resend">
              <button
                type="button"
                className="pwmodal__link"
                disabled={busy || cooldown > 0}
                onClick={() => void sendCode()}
              >
                {cooldown > 0 ? `Send a new code in ${cooldown}s` : "Send a new code"}
              </button>
            </div>
            <div className="modal__actions">
              <button type="button" className="btn btn--glass btn--small" onClick={onClose}>
                Cancel
              </button>
              <button
                type="submit"
                className="btn btn--dark btn--small"
                disabled={busy || code.length !== 6}
              >
                {busy && code.length === 6 ? "Checking…" : "Continue"}
              </button>
            </div>
          </form>
        </div>

        {/* 2. New password */}
        <div
          className={`pwmodal__panel ${pos("password")}`}
          ref={(el) => {
            panels.current.password = el;
          }}
          inert={step !== "password"}
        >
          <form className="modal__body" onSubmit={save}>
            <h2>New password</h2>
            <p className="modal__note">Use at least {MIN} characters.</p>
            <label className="modal__field">
              <span>New password</span>
              <input
                ref={passwordInput}
                className="notes__input"
                name="password"
                type="password"
                autoComplete="new-password"
                required
                minLength={MIN}
                maxLength={MAX}
              />
            </label>
            <label className="modal__field">
              <span>Confirm new password</span>
              <input
                className="notes__input"
                name="confirm"
                type="password"
                autoComplete="new-password"
                required
                minLength={MIN}
                maxLength={MAX}
              />
            </label>
            <label className="password-card__check">
              <input type="checkbox" name="signout" defaultChecked />
              <span>Sign out of all other devices</span>
            </label>
            <ErrorToast message={step === "password" && error} />
            <div className="modal__actions">
              <button
                type="button"
                className="btn btn--glass btn--small"
                disabled={busy}
                onClick={onClose}
              >
                Cancel
              </button>
              <button type="submit" className="btn btn--dark btn--small" disabled={busy}>
                {busy ? "Saving…" : "Save password"}
              </button>
            </div>
          </form>
        </div>

        {/* 3. Done */}
        <div
          className={`pwmodal__panel ${pos("done")}`}
          ref={(el) => {
            panels.current.done = el;
          }}
          inert={step !== "done"}
        >
          <div className="modal__body pwmodal__done">
            <svg className="pwmodal__check" viewBox="0 0 48 48" aria-hidden="true">
              <circle cx="24" cy="24" r="21" />
              <path d="M15 24.5l6 6 12-13" />
            </svg>
            <h2>Password saved</h2>
            <p className="modal__note" role="status">
              {result}
            </p>
            <div className="modal__actions">
              <button type="button" className="btn btn--dark btn--small" onClick={onClose}>
                Done
              </button>
            </div>
          </div>
        </div>
      </div>
    </dialog>
  );
}
