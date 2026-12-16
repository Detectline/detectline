"use client";

/**
 * The team requires two-step verification but the user hasn't turned it on: this card replaces the
 * dashboard pages other than Settings (the api doesn't return this team's data either). The user can
 * turn on 2FA in Settings or switch to another team from the sidebar.
 */
import Link from "next/link";
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";

export function TwoFactorGate({
  blocked,
  teamName,
  children,
}: {
  blocked: boolean;
  teamName: string;
  children: ReactNode;
}) {
  const pathname = usePathname();
  if (!blocked || pathname.startsWith("/dashboard/settings")) return <>{children}</>;
  return (
    <section className="card twofa-gate">
      <h1>Turn on two-step verification</h1>
      <p className="card__note card__note--top">
        {teamName} requires every member to use two-step verification. Turn it on in Settings to see
        this team&apos;s tests and projects.
      </p>
      <div className="twofa__actions">
        <Link href="/dashboard/settings" className="btn btn--dark btn--small">
          Open Settings
        </Link>
      </div>
      <p className="card__note">
        You can also switch to another team from the menu, or ask the team owner if you think this
        is a mistake.
      </p>
    </section>
  );
}
