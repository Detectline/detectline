"use client";

/**
 * The "Profile" card in Settings: change name and email.
 *
 * Changing the email takes two steps (api: auth.ts → changeEmail): on a verified account a
 * confirmation link goes to the old address first, then a verification link to the new one; the
 * address changes only once that is confirmed too. On an unverified account the link goes straight to the new address.
 */
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { authClient } from "@/lib/auth-client";

type Msg = { ok: boolean; text: string } | null;

export function ProfileCard({
  name,
  email,
  emailVerified,
  returned,
}: {
  name: string;
  email: string;
  emailVerified: boolean;
  /** Back from the email link (?email=…) */
  returned: "link" | "error" | null;
}) {
  const router = useRouter();
  const [newName, setNewName] = useState(name);
  const [newEmail, setNewEmail] = useState("");
  const [busy, setBusy] = useState<"name" | "email" | null>(null);
  const [nameMsg, setNameMsg] = useState<Msg>(null);
  const [emailMsg, setEmailMsg] = useState<Msg>(
    returned === "link"
      ? {
          ok: true,
          text: "Link opened. If the email above is still your old one, check your new address for one more link.",
        }
      : returned === "error"
        ? { ok: false, text: "That link has expired or was already used. Start the change again." }
        : null,
  );

  async function saveName(e: FormEvent) {
    e.preventDefault();
    setBusy("name");
    setNameMsg(null);
    const { error } = await authClient.updateUser({ name: newName.trim() });
    setBusy(null);
    if (error) {
      setNameMsg({ ok: false, text: "Couldn't save your name. Try again." });
      return;
    }
    setNameMsg({ ok: true, text: "Saved." });
    router.refresh();
  }

  async function changeEmail(e: FormEvent) {
    e.preventDefault();
    const target = newEmail.trim();
    setBusy("email");
    setEmailMsg(null);
    const { error } = await authClient.changeEmail({
      newEmail: target,
      callbackURL: "/dashboard/settings?email=link",
    });
    setBusy(null);
    if (error) {
      setEmailMsg({
        ok: false,
        text:
          error.status === 429
            ? "Too many attempts. Wait a while and try again."
            : error.message === "Email is the same"
              ? "That's already your email."
              : "Couldn't start the change. Check the address and try again.",
      });
      return;
    }
    setNewEmail("");
    // Same response if the address belongs to another account (so registered addresses can't be discovered)
    setEmailMsg({
      ok: true,
      text: emailVerified
        ? `We sent a link to ${email} to approve the change. After that, we'll send one to ${target} to confirm it. Your email changes once both are done.`
        : `We sent a link to ${target}. Your email changes once you open it.`,
    });
  }

  return (
    <section className="card">
      <h2>Profile</h2>
      <form className="profile__row" onSubmit={saveName}>
        <label htmlFor="profile-name">Name</label>
        <input
          id="profile-name"
          className="notes__input"
          value={newName}
          maxLength={100}
          required
          autoComplete="name"
          onChange={(e) => setNewName(e.target.value)}
        />
        <button
          type="submit"
          className="btn btn--glass btn--small"
          disabled={busy !== null || !newName.trim() || newName.trim() === name}
        >
          {busy === "name" ? "Saving…" : "Save"}
        </button>
        {nameMsg && (
          <p className={nameMsg.ok ? "profile__ok" : "profile__error"} role="status">
            {nameMsg.text}
          </p>
        )}
      </form>

      <form className="profile__row" onSubmit={changeEmail}>
        <label htmlFor="profile-email">Email</label>
        <input
          id="profile-email"
          className="notes__input"
          type="email"
          value={newEmail}
          required
          autoComplete="email"
          placeholder={email}
          onChange={(e) => setNewEmail(e.target.value)}
        />
        <button
          type="submit"
          className="btn btn--glass btn--small"
          disabled={busy !== null || !newEmail.trim()}
        >
          {busy === "email" ? "Sending…" : "Change email"}
        </button>
        <p className="profile__hint">
          Current: <strong>{email}</strong>
          {!emailVerified && " (not confirmed yet)"}
        </p>
        {emailMsg && (
          <p className={emailMsg.ok ? "profile__ok" : "profile__error"} role="status">
            {emailMsg.text}
          </p>
        )}
      </form>
    </section>
  );
}
