"use client";

/**
 * Settings: the GitHub account linked to the Detectline account. People approving tests on a PR
 * are recognized as team members through this link (GitHub's numeric id).
 */
import { ErrorToast } from "@/components/ErrorToast";
import { useEffect, useState } from "react";
import { authClient } from "@/lib/auth-client";
import { oauthErrorMessage } from "@/lib/oauth-errors";
import { useConfirm } from "./ConfirmDialog";

export function GithubAccount({
  linked,
  login,
  accountId,
  enabled,
}: {
  linked: boolean;
  login: string | null;
  /** Better Auth account record (to remove the link) */
  accountId: string | null;
  /** Whether GitHub sign-in/linking is enabled in the api */
  enabled: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Back from GitHub with an error (?error=<code>): show the message, clean up the URL
  useEffect(() => {
    const url = new URL(window.location.href);
    const code = url.searchParams.get("error");
    if (!code) return;
    setError(oauthErrorMessage(code));
    url.searchParams.delete("error");
    url.searchParams.delete("error_description");
    window.history.replaceState(null, "", url.pathname + url.search + url.hash);
  }, []);

  async function connect() {
    setBusy(true);
    setError(null);
    const { error } = await authClient.linkSocial({
      provider: "github",
      callbackURL: "/dashboard/settings",
      errorCallbackURL: "/dashboard/settings",
    });
    if (error) {
      setBusy(false);
      setError(
        error.code === "ACCOUNT_ALREADY_LINKED_TO_DIFFERENT_USER"
          ? "That GitHub account is already connected to another Detectline account."
          : "Couldn't connect GitHub. Try again.",
      );
    }
  }

  const confirm = useConfirm();

  function askDisconnect() {
    confirm.open({
      title: "Disconnect GitHub?",
      body: "Until you connect it again, your approvals on pull requests won't count as a team member's.",
      confirmLabel: "Disconnect",
      danger: true,
      run: async () => {
        await disconnect();
        return null;
      },
    });
  }

  async function disconnect() {
    setBusy(true);
    setError(null);
    const { error } = await authClient.unlinkAccount({ accountId: accountId ?? "" });
    if (error) {
      setBusy(false);
      setError(
        error.code === "FAILED_TO_UNLINK_LAST_ACCOUNT"
          ? "You signed up with GitHub, so it's your only way to sign in and can't be disconnected."
          : "Couldn't disconnect GitHub. Try again.",
      );
      return;
    }
    window.location.reload();
  }

  return (
    <section className="card card--row">
      {confirm.dialog}
      <div>
        <h2>GitHub account</h2>
        <p className="card__note">
          {linked
            ? `Connected as ${login ? `@${login}` : "your GitHub account"}. When you approve a test on a pull request, Detectline recognizes you as a member of your teams.`
            : "Connect your GitHub account so Detectline recognizes you when you approve tests on pull requests. Your teams may require it."}
        </p>
        <ErrorToast message={error} />
      </div>
      {enabled &&
        (linked ? (
          <button type="button" className="btn btn--glass" disabled={busy} onClick={askDisconnect}>
            Disconnect
          </button>
        ) : (
          <button type="button" className="btn btn--dark" disabled={busy} onClick={connect}>
            Connect GitHub
          </button>
        ))}
    </section>
  );
}
