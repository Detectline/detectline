"use client";

/**
 * Confirmation dialog: replaces the browser's confirm() box, with the same look as the change-password dialog.
 *
 *   const confirm = useConfirm();
 *   ...
 *   {confirm.dialog}
 *   confirm.open({ title, body, confirmLabel, danger, stepUp, run })
 *
 * stepUp: the action needs re-authentication in the api (api: teams/step-up.ts requireStepUp). The
 * dialog asks the api what to request: the authenticator app code, an emailed code (sent
 * automatically on open) or the password. Accounts that only sign in with GitHub aren't asked
 * anything.
 * run: performs the action; returns null on success, otherwise the api's error code or a sentence.
 * The error is shown in the dialog, which stays open.
 */
import { ErrorToast } from "@/components/ErrorToast";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
} from "react";

export type StepUpMethod = "code" | "email" | "password" | null;
export type StepUpProof = { code?: string; password?: string };

export interface ConfirmField {
  name: string;
  label: string;
  placeholder?: string;
  initial?: string;
  /** At least this many characters (excluding spaces); default 1 */
  minLength?: number;
  /** Single line (like an amount); multi-line if not set */
  short?: boolean;
}

export interface ConfirmOptions {
  title: string;
  body?: ReactNode;
  confirmLabel: string;
  /** Red confirm button (delete, remove) */
  danger?: boolean;
  /** The action needs a 2FA code or the password */
  stepUp?: boolean;
  /** Asks for the password whatever the method (e.g. Better Auth's disable-2FA endpoint needs it) */
  askPassword?: boolean;
  /** Text fields in the dialog (e.g. a suspension reason); their values reach run as the second argument */
  fields?: ConfirmField[];
  run: (proof: StepUpProof, values: Record<string, string>) => Promise<string | null>;
}

const MESSAGES: Record<string, string> = {
  two_factor_code_required: "Enter the 6-digit code.",
  wrong_code: "That code isn't right. Enter the newest code.",
  password_required: "Enter your password.",
  wrong_password: "That password isn't right.",
  wait: "Wait a few seconds before asking for another code.",
  rate_limited: "Too many attempts. Wait a few minutes and try again.",
};
const RESEND_AFTER = 30;

/** The verification method: asked once since it doesn't change during the session. */
let methodCache: Promise<StepUpMethod> | null = null;
function stepUpMethod(): Promise<StepUpMethod> {
  methodCache ??= fetch("/api/me/step-up", { credentials: "include" })
    .then((r) => (r.ok ? (r.json() as Promise<{ method: StepUpMethod }>) : { method: null }))
    .then((d) => d.method)
    .catch(() => {
      methodCache = null;
      return null;
    });
  return methodCache;
}

export function useConfirm() {
  const [options, setOptions] = useState<ConfirmOptions | null>(null);
  const open = useCallback((o: ConfirmOptions) => setOptions(o), []);
  const dialog = options ? (
    <ConfirmDialog key={options.title} options={options} onClose={() => setOptions(null)} />
  ) : null;
  return { open, dialog };
}

function ConfirmDialog({ options, onClose }: { options: ConfirmOptions; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const titleId = useId();
  const [method, setMethod] = useState<StepUpMethod | "loading">(
    options.askPassword ? "password" : options.stepUp ? "loading" : null,
  );
  const [secret, setSecret] = useState("");
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries((options.fields ?? []).map((f) => [f.name, f.initial ?? ""])),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState(false);
  const [cooldown, setCooldown] = useState(0);

  const sendCode = useCallback(async () => {
    setError(null);
    const res = await fetch("/api/me/step-up/code", {
      method: "POST",
      credentials: "include",
      headers: { "content-type": "application/json" },
      body: "{}",
    }).catch(() => null);
    if (res?.ok || res?.status === 429) {
      // 429: just sent, that code is still valid
      setSent(true);
      setCooldown(RESEND_AFTER);
    } else {
      setError("Couldn't send the code. Try again.");
    }
    input.current?.focus();
  }, []);

  useEffect(() => {
    ref.current?.showModal();
    if (options.askPassword) {
      setTimeout(() => input.current?.focus(), 0);
      return;
    }
    if (!options.stepUp) return;
    let live = true;
    void stepUpMethod().then((m) => {
      if (!live) return;
      setMethod(m);
      if (m === "email") void sendCode();
      else setTimeout(() => input.current?.focus(), 0);
    });
    return () => {
      live = false;
    };
  }, [options.stepUp, options.askPassword, sendCode]);

  useEffect(() => {
    if (cooldown <= 0) return;
    const t = setTimeout(() => setCooldown((c) => c - 1), 1000);
    return () => clearTimeout(t);
  }, [cooldown]);

  const asksCode = method === "code" || method === "email";
  const asksPassword = method === "password";
  const textOk = (options.fields ?? []).every(
    (f) => (values[f.name] ?? "").trim().length >= (f.minLength ?? 1),
  );
  const ready =
    textOk &&
    (method === null ||
      (asksCode && secret.replace(/\s/g, "").length === 6) ||
      (asksPassword && secret.length > 0));

  async function confirm() {
    if (busy || !ready) return;
    setBusy(true);
    setError(null);
    const proof: StepUpProof = asksCode
      ? { code: secret.replace(/\s/g, "") }
      : asksPassword
        ? { password: secret }
        : {};
    const trimmed = Object.fromEntries(Object.entries(values).map(([k, v]) => [k, v.trim()]));
    const err = await options.run(proof, trimmed).catch(() => "network");
    setBusy(false);
    if (!err) {
      ref.current?.close();
      return;
    }
    if (err === "wrong_code" || err === "wrong_password") setSecret("");
    setError(
      MESSAGES[err] ??
        (err === "network"
          ? "Couldn't reach Detectline. Check your connection and try again."
          : err.includes(" ")
            ? err
            : "Something went wrong. Try again."),
    );
    input.current?.focus();
  }

  return (
    <dialog
      ref={ref}
      className="modal confirm"
      aria-labelledby={titleId}
      onClose={onClose}
      onCancel={(e) => {
        if (busy) e.preventDefault();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) ref.current?.close();
      }}
    >
      <form
        className="modal__body"
        onSubmit={(e) => {
          e.preventDefault();
          void confirm();
        }}
      >
        <h2 id={titleId}>{options.title}</h2>
        {options.body && <div className="modal__note confirm__body">{options.body}</div>}

        {options.fields?.map((f, i) => (
          <label key={f.name} className="modal__field">
            <span>{f.label}</span>
            {f.short ? (
              <input
                className="notes__input"
                placeholder={f.placeholder}
                value={values[f.name] ?? ""}
                autoFocus={i === 0}
                maxLength={200}
                onChange={(e) => setValues((v) => ({ ...v, [f.name]: e.target.value }))}
              />
            ) : (
              <textarea
                className="notes__input modal__textarea"
                rows={3}
                maxLength={500}
                placeholder={f.placeholder}
                value={values[f.name] ?? ""}
                autoFocus={i === 0}
                onChange={(e) => setValues((v) => ({ ...v, [f.name]: e.target.value }))}
              />
            )}
          </label>
        ))}

        {(options.stepUp || options.askPassword) && (
          <div className="confirm__stepup">
            {method === "loading" && <p className="muted">Checking how to confirm…</p>}
            {method === "code" && (
              <p className="confirm__hint">
                Enter the code from your authenticator app to confirm.
              </p>
            )}
            {method === "email" && (
              <p className="confirm__hint">
                {sent
                  ? "We emailed you a 6-digit code. Enter it to confirm."
                  : "Sending a code to your email…"}
              </p>
            )}
            {method === "password" && (
              <p className="confirm__hint">Enter your password to confirm.</p>
            )}
            {(asksCode || asksPassword) && (
              <label className="modal__field">
                <span className="sr-only">{asksCode ? "Code" : "Password"}</span>
                <input
                  ref={input}
                  className={`notes__input${asksCode ? " pwmodal__code" : ""}`}
                  value={secret}
                  aria-invalid={Boolean(error) || undefined}
                  onChange={(e) => {
                    const v = asksCode
                      ? e.target.value.replace(/\D/g, "").slice(0, 6)
                      : e.target.value;
                    setSecret(v);
                    if (error) setError(null);
                  }}
                  {...(asksCode
                    ? {
                        inputMode: "numeric" as const,
                        autoComplete: "one-time-code",
                        placeholder: "000000",
                        maxLength: 6,
                      }
                    : {
                        type: "password",
                        autoComplete: "current-password",
                        placeholder: "Password",
                        maxLength: 200,
                      })}
                />
              </label>
            )}
            {method === "email" && (
              <button
                type="button"
                className="pwmodal__link confirm__resend"
                disabled={busy || cooldown > 0}
                onClick={() => void sendCode()}
              >
                {cooldown > 0 ? `Send a new code in ${cooldown}s` : "Send a new code"}
              </button>
            )}
          </div>
        )}

        <ErrorToast message={error} />

        <div className="modal__actions">
          <button
            type="button"
            className="btn btn--glass btn--small"
            disabled={busy}
            onClick={() => ref.current?.close()}
          >
            Cancel
          </button>
          <button
            type="submit"
            className={`btn btn--small ${options.danger ? "btn--danger" : "btn--dark"}`}
            disabled={busy || method === "loading" || !ready}
          >
            {busy ? "Working…" : options.confirmLabel}
          </button>
        </div>
      </form>
    </dialog>
  );
}

/** Verification errors: the dialog shows these with its own text; callers shouldn't translate them */
export const STEP_UP_ERRORS = new Set(Object.keys(MESSAGES));

/** In-app request: null on success, otherwise the api's error code (for ConfirmOptions.run). */
export async function request(
  path: string,
  method: string,
  body?: unknown,
): Promise<string | null> {
  const res = await fetch(`/api${path}`, {
    method,
    credentials: "include",
    headers: body !== undefined ? { "content-type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (res.ok) return null;
  if (res.status === 429) return "rate_limited";
  const data = (await res.json().catch(() => ({}))) as { error?: unknown };
  return typeof data.error === "string" ? data.error : `http_${res.status}`;
}

/**
 * One dialog for the whole page: the dashboard and admin layouts are wrapped in it, and components
 * open it with useAsk() (no need to place their own {confirm.dialog}).
 */
const AskContext = createContext<((o: ConfirmOptions) => void) | null>(null);

export function ConfirmProvider({ children }: { children: ReactNode }) {
  const confirm = useConfirm();
  return (
    <AskContext.Provider value={confirm.open}>
      {children}
      {confirm.dialog}
    </AskContext.Provider>
  );
}

/** Opens the confirmation dialog; falls back to the browser's box without a provider (e.g. in tests). */
export function useAsk(): (o: ConfirmOptions) => void {
  const open = useContext(AskContext);
  return useCallback(
    (o: ConfirmOptions) => {
      if (open) return open(o);
      if (window.confirm(o.title)) void o.run({}, {});
    },
    [open],
  );
}

/** Simple delete confirmation: the dialog opens and `action` runs on confirm (errors show in its own UI). */
export function useAskDelete() {
  const ask = useAsk();
  return useCallback(
    (title: string, body: string, confirmLabel: string, action: () => unknown) =>
      ask({
        title,
        body,
        confirmLabel,
        danger: true,
        run: async () => {
          await action();
          return null;
        },
      }),
    [ask],
  );
}
