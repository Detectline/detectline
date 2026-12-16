"use client";

/**
 * Confirmation for linking an installation to the team. When the install started on GitHub (not
 * from our "Connect GitHub" button), the user is asked before linking.
 */
import Link from "next/link";
import { useState } from "react";

export function LinkInstallation({ token }: { token: string }) {
  const [state, setState] = useState<"idle" | "pending" | "error">("idle");

  async function link() {
    setState("pending");
    const res = await fetch("/api/github/link", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token }),
    }).catch(() => null);
    if (!res?.ok) {
      setState("error");
      return;
    }
    const { result } = (await res.json()) as { result: string };
    window.location.assign(`/dashboard/github?github=${result}`);
  }

  return (
    <>
      {state === "error" && (
        <p className="auth-card__body" role="alert">
          This link has expired or was already used. Start again from your account page.
        </p>
      )}
      <div className="auth-card__actions">
        <button className="btn btn--dark" onClick={link} disabled={state === "pending"}>
          {state === "pending" ? "Linking…" : "Link to this team"}
        </button>
        <Link href="/dashboard" className="btn btn--glass">
          Cancel
        </Link>
      </div>
    </>
  );
}
