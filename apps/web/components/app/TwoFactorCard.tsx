"use client";

/**
 * The "Two-step verification" card in Settings. One of two methods is chosen (one on at a time):
 * - Authenticator app (recommended): password → QR code → verify the first code → backup codes.
 * - Email code: password → enter the emailed code → backup codes.
 * Switching methods turns off the current one first, then sets up the other (with one password entry).
 * Turning on, turning off and regenerating codes require the password. On accounts without a password
 * (GitHub-only sign-in) GitHub's own verification applies, and the card says so.
 */
import { ErrorToast } from "@/components/ErrorToast";
import { useRouter } from "next/navigation";
import QRCode from "qrcode";
import { useEffect, useState, type FormEvent } from "react";
import { authClient } from "@/lib/auth-client";
import { useConfirm } from "./ConfirmDialog";

export type TwoFactorMethod = "totp" | "email";

type Step =
  | { kind: "idle" }
  | { kind: "password"; action: "enable" | "disable" | "codes"; target?: TwoFactorMethod }
  | { kind: "scan"; uri: string; secret: string; qr: string; codes: string[] }
  | { kind: "email"; codes: string[] }
  | { kind: "codes"; codes: string[] };

const METHODS: { id: TwoFactorMethod; name: string; note: string }[] = [
  {
    id: "totp",
    name: "Authenticator app",
    note: "A code from 1Password, Google Authenticator, Authy or a similar app. Works offline.",
  },
  {
    id: "email",
    name: "Email codes",
    note: "We email you a 6-digit code each time you sign in.",
  },
];

const secretOf = (uri: string) => new URL(uri).searchParams.get("secret") ?? "";

function BackupCodes({ codes }: { codes: string[] }) {
  const [copied, setCopied] = useState(false);
  const text = codes.join("\n");
  return (
    <div className="twofa__codes">
      <ul>
        {codes.map((c) => (
          <li key={c}>
            <code>{c}</code>
          </li>
        ))}
      </ul>
      <div className="twofa__actions">
        <button
          type="button"
          className="btn btn--glass btn--small"
          onClick={async () => {
            await navigator.clipboard.writeText(text).catch(() => {});
            setCopied(true);
          }}
        >
          {copied ? "Copied" : "Copy codes"}
        </button>
        <a
          className="btn btn--glass btn--small"
          download="detectline-backup-codes.txt"
          href={`data:text/plain;charset=utf-8,${encodeURIComponent(
            `Detectline backup codes. Each works once.\n\n${text}\n`,
          )}`}
        >
          Download
        </a>
      </div>
    </div>
  );
}

export function TwoFactorCard({
  enabled,
  method,
  hasPassword,
  email,
}: {
  enabled: boolean;
  method: TwoFactorMethod | null;
  hasPassword: boolean;
  email: string;
}) {
  const router = useRouter();
  const [step, setStep] = useState<Step>({ kind: "idle" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // Show the right state right away until the page reloads. Older accounts with no method use the app.
  const initial = enabled ? (method ?? "totp") : null;
  const [active, setActive] = useState<TwoFactorMethod | null>(initial);
  useEffect(() => setActive(initial), [initial]);

  useEffect(() => {
    setError(null);
    setNotice(null);
  }, [step.kind]);

  const wrongPassword = (status?: number) =>
    status === 400 || status === 401 ? "That password is incorrect." : null;

  async function sendEmailCode(): Promise<boolean> {
    const { error } = await authClient.twoFactor.sendOtp();
    if (error) {
      setError(
        error.status === 429
          ? "Wait a few seconds before asking for another code."
          : "Couldn't send the code. Try again.",
      );
      return false;
    }
    return true;
  }

  async function start(target: TwoFactorMethod, password: string) {
    const { data, error } = await authClient.twoFactor.enable({ password });
    if (error || !data || !("totpURI" in data)) {
      setError(wrongPassword(error?.status) ?? "Couldn't start. Try again.");
      return;
    }
    if (target === "email") {
      setStep({ kind: "email", codes: data.backupCodes });
      await sendEmailCode();
      return;
    }
    const qr = await QRCode.toString(data.totpURI, { type: "svg", margin: 1, width: 180 });
    setStep({
      kind: "scan",
      uri: data.totpURI,
      secret: secretOf(data.totpURI),
      qr,
      codes: data.backupCodes,
    });
  }

  async function withPassword(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (step.kind !== "password") return;
    const password = String(new FormData(e.currentTarget).get("password") ?? "");
    setBusy(true);
    setError(null);
    try {
      if (step.action === "enable") {
        const target = step.target ?? "totp";
        // Switching methods: turn off the current one and set up the new one
        if (active) {
          const { error } = await authClient.twoFactor.disable({ password });
          if (error) {
            setError(wrongPassword(error.status) ?? "Couldn't switch. Try again.");
            return;
          }
          setActive(null);
          router.refresh();
        }
        await start(target, password);
        return;
      }
      if (step.action === "disable") {
        const { error } = await authClient.twoFactor.disable({ password });
        if (error) {
          setError(wrongPassword(error.status) ?? "Couldn't turn it off. Try again.");
          return;
        }
        setActive(null);
        setStep({ kind: "idle" });
        router.refresh();
        return;
      }
      const { data, error } = await authClient.twoFactor.generateBackupCodes({ password });
      if (error || !data) {
        setError(wrongPassword(error?.status) ?? "Couldn't make new codes. Try again.");
        return;
      }
      setStep({ kind: "codes", codes: data.backupCodes });
    } finally {
      setBusy(false);
    }
  }

  // Turning off and new backup codes: a confirmation dialog that asks for the password (Better Auth requires it)
  const confirm = useConfirm();
  function askTurnOff() {
    setError(null);
    confirm.open({
      title: "Turn off two-step verification?",
      body: "Signing in will only need your password. If your team requires two-step verification, you'll lose access to it until you turn it on again.",
      confirmLabel: "Turn off",
      danger: true,
      askPassword: true,
      run: async ({ password = "" }) => {
        const { error } = await authClient.twoFactor.disable({ password });
        if (error)
          return wrongPassword(error.status)
            ? "wrong_password"
            : "Couldn't turn it off. Try again.";
        setActive(null);
        setStep({ kind: "idle" });
        router.refresh();
        return null;
      },
    });
  }
  function askNewCodes() {
    setError(null);
    confirm.open({
      title: "Make new backup codes?",
      body: "Your old backup codes stop working. Save the new ones somewhere safe.",
      confirmLabel: "Make new codes",
      askPassword: true,
      run: async ({ password = "" }) => {
        const { data, error } = await authClient.twoFactor.generateBackupCodes({ password });
        if (error || !data)
          return wrongPassword(error?.status)
            ? "wrong_password"
            : "Couldn't make new codes. Try again.";
        setStep({ kind: "codes", codes: data.backupCodes });
        return null;
      },
    });
  }

  async function confirmCode(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (step.kind !== "scan" && step.kind !== "email") return;
    const code = String(new FormData(e.currentTarget).get("code") ?? "").replace(/\s+/g, "");
    setBusy(true);
    setError(null);
    const { error } =
      step.kind === "scan"
        ? await authClient.twoFactor.verifyTotp({ code })
        : await authClient.twoFactor.verifyOtp({ code });
    setBusy(false);
    if (error) {
      setError(
        step.kind === "scan"
          ? "That code didn't work. Check the time on your phone and try the newest code."
          : "That code didn't work. Use the newest code we emailed you.",
      );
      return;
    }
    setActive(step.kind === "scan" ? "totp" : "email");
    setStep({ kind: "codes", codes: step.codes });
    router.refresh();
  }

  if (!hasPassword) {
    return (
      <section className="card">
        <h2>Two-step verification</h2>
        <p className="card__note">
          You sign in with GitHub, so GitHub&apos;s own two-factor authentication protects your
          account. Turn it on in your GitHub settings.
        </p>
      </section>
    );
  }

  const codeInput = (
    <input
      id="twofa-code"
      className="notes__input"
      name="code"
      required
      autoFocus
      inputMode="numeric"
      autoComplete="one-time-code"
      pattern="[0-9 ]{6,7}"
      maxLength={7}
      placeholder="123 456"
    />
  );
  const cancel = (
    <button
      type="button"
      className="btn btn--glass btn--small"
      disabled={busy}
      onClick={() => setStep({ kind: "idle" })}
    >
      Cancel
    </button>
  );

  return (
    <section className="card">
      {confirm.dialog}
      <div className="card__head">
        <h2>Two-step verification</h2>
        <span className={`badge badge--${active ? "pass" : "muted"}`}>{active ? "On" : "Off"}</span>
      </div>
      <p className="card__note card__note--top">
        After your password, Detectline also asks for a one-time code. Someone with your password
        alone can&apos;t sign in. Pick one way to get the code.
      </p>

      {step.kind === "idle" && (
        <>
          <ul className="twofa__methods">
            {METHODS.map((m) => {
              const on = active === m.id;
              return (
                <li key={m.id} className={`twofa__method${on ? " is-active" : ""}`}>
                  <div className="twofa__method-text">
                    <div className="twofa__method-name">
                      <strong>{m.name}</strong>
                      {m.id === "totp" && <span className="badge badge--muted">Recommended</span>}
                      {on && <span className="badge badge--pass">In use</span>}
                    </div>
                    <p>{m.note}</p>
                  </div>
                  {!on && (
                    <button
                      type="button"
                      className={`btn btn--small ${active ? "btn--glass" : "btn--dark"}`}
                      onClick={() => setStep({ kind: "password", action: "enable", target: m.id })}
                    >
                      {active ? "Switch to this" : "Set up"}
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
          {active && (
            <div className="twofa__actions">
              <button type="button" className="btn btn--glass btn--small" onClick={askNewCodes}>
                New backup codes
              </button>
              <button type="button" className="btn btn--glass btn--small" onClick={askTurnOff}>
                Turn off
              </button>
            </div>
          )}
        </>
      )}

      {step.kind === "password" && (
        <form className="twofa__form" onSubmit={withPassword}>
          <label htmlFor="twofa-password">
            {step.action === "enable"
              ? active
                ? `Enter your password to switch to ${step.target === "email" ? "email codes" : "an authenticator app"}`
                : `Enter your password to set up ${step.target === "email" ? "email codes" : "an authenticator app"}`
              : step.action === "disable"
                ? "Enter your password to turn it off"
                : "Enter your password to make new backup codes (the old ones stop working)"}
          </label>
          <div className="twofa__row">
            <input
              id="twofa-password"
              className="notes__input"
              name="password"
              type="password"
              required
              autoFocus
              autoComplete="current-password"
            />
            <button type="submit" className="btn btn--dark btn--small" disabled={busy}>
              {busy ? "Checking…" : "Continue"}
            </button>
            {cancel}
          </div>
        </form>
      )}

      {step.kind === "scan" && (
        <div className="twofa__setup">
          <div
            className="twofa__qr"
            role="img"
            aria-label="QR code for your authenticator app"
            // The code here is an SVG generated on this page (not external content)
            dangerouslySetInnerHTML={{ __html: step.qr }}
          />
          <div className="twofa__steps">
            <p>
              <strong>1.</strong> Scan the QR code with your authenticator app. Can&apos;t scan it?
              Enter this key instead:
            </p>
            <code className="twofa__secret">{step.secret.replace(/(.{4})/g, "$1 ").trim()}</code>
            <form className="twofa__form" onSubmit={confirmCode}>
              <label htmlFor="twofa-code">
                <strong>2.</strong> Enter the 6-digit code the app shows
              </label>
              <div className="twofa__row">
                {codeInput}
                <button type="submit" className="btn btn--dark btn--small" disabled={busy}>
                  {busy ? "Checking…" : "Turn on"}
                </button>
                {cancel}
              </div>
            </form>
          </div>
        </div>
      )}

      {step.kind === "email" && (
        <form className="twofa__form" onSubmit={confirmCode}>
          <label htmlFor="twofa-code">
            Enter the 6-digit code we sent to <strong>{email}</strong>. It works for 10 minutes.
          </label>
          <div className="twofa__row">
            {codeInput}
            <button type="submit" className="btn btn--dark btn--small" disabled={busy}>
              {busy ? "Checking…" : "Turn on"}
            </button>
            <button
              type="button"
              className="btn btn--glass btn--small"
              disabled={busy}
              onClick={async () => {
                setError(null);
                setNotice(null);
                if (await sendEmailCode()) setNotice("We sent a new code.");
              }}
            >
              Send a new code
            </button>
            {cancel}
          </div>
        </form>
      )}

      {step.kind === "codes" && (
        <div className="twofa__done">
          <p>
            <strong>Save these backup codes.</strong> If you can&apos;t get a code, each one lets
            you sign in once. This is the only time they&apos;re shown.
          </p>
          <BackupCodes codes={step.codes} />
          <button
            type="button"
            className="btn btn--dark btn--small"
            onClick={() => setStep({ kind: "idle" })}
          >
            I&apos;ve saved them
          </button>
        </div>
      )}

      {notice && !error && (
        <p className="twofa__notice" role="status">
          {notice}
        </p>
      )}
      <ErrorToast message={error} />
    </section>
  );
}
