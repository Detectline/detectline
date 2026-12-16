"use client";

/**
 * Admin panel actions. Every request goes to /api/admin with the secret key (X-Admin-Key); the api
 * re-checks identity, 2FA and the open lock each time (admin/guard.ts).
 */
import { ErrorToast } from "@/components/ErrorToast";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { useConfirm } from "@/components/app/ConfirmDialog";

async function adminPost(key: string, path: string, body: unknown = {}) {
  const res = await fetch(`/api/admin${path}`, {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json", "x-admin-key": key },
    body: JSON.stringify(body),
  }).catch(() => null);
  const data = (await res?.json().catch(() => null)) as Record<string, unknown> | null;
  return { ok: Boolean(res?.ok), status: res?.status ?? 0, data };
}

const ERRORS: Record<string, string> = {
  wrong_code: "That code didn't work. Wait for the next one and try again.",
  email_taken: "An account with this email already exists.",
  invalid_name: "Use a real name: up to 100 characters, no links.",
  cannot_ban_admin: "Admins can't be suspended from the panel.",
  validation: "Check the fields and try again.",
  locked: "The panel locked. Reload the page and unlock it again.",
  wait: "Wait a few seconds before asking for another code.",
  not_email_method: "Reload the page and try again.",
};
const errorText = (r: { status: number; data: Record<string, unknown> | null }) =>
  ERRORS[String(r.data?.error)] ??
  (r.status === 404 ? "Access denied." : "Something went wrong. Try again.");

/** Unlock: the 6-digit code from the authenticator app or email. */
export function AdminUnlock({
  adminKey,
  email,
  method,
}: {
  adminKey: string;
  email: string;
  method: "totp" | "email";
}) {
  const router = useRouter();
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState(false);

  async function sendCode() {
    setBusy(true);
    setError(null);
    const r = await adminPost(adminKey, "/unlock/code");
    setBusy(false);
    if (!r.ok) return setError(errorText(r));
    setSent(true);
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const r = await adminPost(adminKey, "/unlock", { code });
    setBusy(false);
    if (!r.ok) {
      setCode("");
      return setError(errorText(r));
    }
    router.refresh();
  }

  return (
    <form className="form auth-card admin-unlock" onSubmit={submit}>
      <div className="auth-card__head">
        <span className="admin-pill admin-pill--light">Admin</span>
        <h1>Unlock the panel.</h1>
        <p>
          Signed in as <strong>{email}</strong>.{" "}
          {method === "email"
            ? sent
              ? "Enter the 6-digit code we emailed you. It works for 10 minutes."
              : "We'll email you a 6-digit code."
            : "Enter the 6-digit code from your authenticator app."}
        </p>
      </div>
      {method === "email" && (
        <button
          type="button"
          className="btn btn--glass"
          disabled={busy}
          onClick={() => void sendCode()}
        >
          {sent ? "Send a new code" : "Email me a code"}
        </button>
      )}
      <label className="field">
        <span>Code</span>
        <input
          className="admin-input--code"
          inputMode="numeric"
          autoComplete="one-time-code"
          pattern="\d{6}"
          maxLength={6}
          required
          autoFocus
          placeholder="000000"
          value={code}
          onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))}
        />
      </label>
      <ErrorToast message={error} />
      <button
        className="btn btn--dark auth-card__submit"
        disabled={busy || code.length !== 6 || (method === "email" && !sent)}
      >
        {busy ? "Checking…" : "Unlock"}
      </button>
      <p className="auth-card__fine">
        Each code works once. 5 wrong codes lock this account and IP for an hour.
      </p>
    </form>
  );
}

export function CreateUserForm({ adminKey }: { adminKey: string }) {
  const router = useRouter();
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string; secret?: string } | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setMsg(null);
    const r = await adminPost(adminKey, "/users", {
      name,
      email,
      ...(password && { password }),
    });
    setBusy(false);
    if (!r.ok) return setMsg({ ok: false, text: errorText(r) });
    setMsg({
      ok: true,
      text: `Created ${email}.`,
      ...(typeof r.data?.password === "string" && { secret: r.data.password }),
    });
    setName("");
    setEmail("");
    setPassword("");
    router.refresh();
  }

  return (
    <div>
      <form className="admin-form" onSubmit={submit}>
        <label>
          Name
          <input
            className="admin-input"
            required
            maxLength={100}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <label>
          Email
          <input
            className="admin-input"
            type="email"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
        </label>
        <label>
          Password (leave empty to generate)
          <input
            className="admin-input"
            type="password"
            minLength={10}
            autoComplete="new-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </label>
        <button className="btn btn--dark btn--small" disabled={busy}>
          {busy ? "Creating…" : "Create user"}
        </button>
      </form>
      {msg && (
        <p className={msg.ok ? "admin-ok" : "admin-error"} role="status">
          {msg.text}
          {msg.secret && (
            <>
              {" "}
              Generated password, shown only once:{" "}
              <code className="admin-secret">{msg.secret}</code>
            </>
          )}
        </p>
      )}
    </div>
  );
}

/** Suspend / unsuspend a user. Suspending asks for a reason. */
export function BanToggle({
  adminKey,
  userId,
  email,
  banned,
}: {
  adminKey: string;
  userId: string;
  email: string;
  banned: boolean;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const confirm = useConfirm();
  function toggle() {
    setError(null);
    confirm.open(
      banned
        ? {
            title: `Lift the suspension for ${email}?`,
            body: "They can sign in again right away.",
            confirmLabel: "Unsuspend",
            run: () => send({}),
          }
        : {
            title: `Suspend ${email}?`,
            body: "They are signed out everywhere and can't sign in until you lift it.",
            confirmLabel: "Suspend",
            danger: true,
            fields: [{ name: "reason", label: "Reason (saved in the log)", minLength: 3 }],
            run: (_, v) => send({ reason: v.reason }),
          },
    );
  }
  async function send(body: unknown): Promise<string | null> {
    setBusy(true);
    const r = await adminPost(adminKey, `/users/${userId}/${banned ? "unban" : "ban"}`, body);
    setBusy(false);
    if (!r.ok) return errorText(r);
    router.refresh();
    return null;
  }
  return (
    <>
      <button
        className={`btn btn--small ${banned ? "btn--glass" : "btn--glass admin-danger"}`}
        onClick={toggle}
        disabled={busy}
      >
        {banned ? "Unsuspend" : "Suspend"}
      </button>
      {confirm.dialog}
      <ErrorToast message={error} />
    </>
  );
}

/** Block / unblock a team's tests. */
export function TeamActions({
  adminKey,
  teamId,
  name,
  blocked,
}: {
  adminKey: string;
  teamId: string;
  name: string;
  blocked: boolean;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const confirm = useConfirm();
  async function run(path: string, body: unknown): Promise<string | null> {
    setBusy(true);
    setError(null);
    const r = await adminPost(adminKey, `/teams/${teamId}/${path}`, body);
    setBusy(false);
    if (!r.ok) return errorText(r);
    router.refresh();
    return null;
  }

  return (
    <div className="admin-row-actions">
      <button
        className={`btn btn--small ${blocked ? "btn--glass" : "btn--glass admin-danger"}`}
        disabled={busy}
        onClick={() =>
          confirm.open(
            blocked
              ? {
                  title: `Resume test runs for ${name}?`,
                  confirmLabel: "Resume runs",
                  run: () => run("unblock", {}),
                }
              : {
                  title: `Pause test runs for ${name}?`,
                  body: "New tests won't start until you resume them.",
                  confirmLabel: "Pause runs",
                  danger: true,
                  fields: [{ name: "reason", label: "Reason (saved in the log)", minLength: 3 }],
                  run: (_, v) => run("block", { reason: v.reason }),
                },
          )
        }
      >
        {blocked ? "Resume runs" : "Pause runs"}
      </button>
      {confirm.dialog}
      <ErrorToast message={error} />
    </div>
  );
}
