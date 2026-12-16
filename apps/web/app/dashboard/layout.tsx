import type { ReactNode } from "react";
import { redirect } from "next/navigation";
import { AppShell } from "@/components/app/AppShell";
import { ConfirmProvider } from "@/components/app/ConfirmDialog";
import { MissingKeyNotice, RunsPausedNotice } from "@/components/app/UsageNotices";
import { TwoFactorGate } from "@/components/app/TwoFactorGate";
import { getUsage } from "@/lib/account-data";
import { getSession } from "@/lib/session";
import { getTeams } from "@/lib/team";

export default async function DashboardLayout({ children }: { children: ReactNode }) {
  const session = await getSession();
  if (!session) redirect("/sign-in?next=/dashboard");
  const [teams, usage] = await Promise.all([getTeams(), getUsage()]);
  return (
    <ConfirmProvider>
      <AppShell
        user={{ name: session.user.name, email: session.user.email }}
        team={teams ? { active: teams.active, teams: teams.teams } : null}
      >
        <TwoFactorGate
          blocked={teams?.twoFactorBlocked === true}
          teamName={teams?.active.name ?? "This team"}
        >
          {/* On top of every page: tests paused (api: teams/run-block.ts) or no Anthropic key */}
          {usage?.runsBlocked && <RunsPausedNotice />}
          {usage && !usage.modelKey && (
            <MissingKeyNotice canSetKey={teams?.permissions.modelKey ?? false} />
          )}
          {children}
        </TwoFactorGate>
      </AppShell>
    </ConfirmProvider>
  );
}
