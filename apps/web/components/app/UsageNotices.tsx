"use client";

/**
 * Banners on top of every dashboard page:
 *   MissingKeyNotice  the team has no Anthropic API key, so no test can start (not on Overview,
 *                     whose Get started card says it, or on Usage, where the key is added)
 *   RunsPausedNotice  an admin paused the team's tests (api: teams/run-block.ts)
 */
import Link from "next/link";
import { usePathname } from "next/navigation";

export function MissingKeyNotice({ canSetKey }: { canSetKey: boolean }) {
  const pathname = usePathname();
  if (pathname === "/dashboard" || pathname.startsWith("/dashboard/usage")) return null;
  return (
    <div className="notice notice--alert" role="status">
      <p>
        <strong>Add an Anthropic API key to start testing.</strong> Tests run on your own key.
        {!canSetKey && " Ask your team's owner to add one."}
      </p>
      {canSetKey && (
        <Link href="/dashboard/usage#anthropic-key" className="btn btn--dark btn--small">
          Add API key
        </Link>
      )}
    </div>
  );
}

export function RunsPausedNotice() {
  return (
    <div className="notice notice--alert" role="alert">
      <p>
        <strong>Test runs are paused for this account.</strong> New tests won&apos;t start until an
        administrator turns them back on.
      </p>
    </div>
  );
}
