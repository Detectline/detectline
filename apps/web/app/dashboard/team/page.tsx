import type { Metadata } from "next";
import { ApiKeys } from "@/components/app/ApiKeys";
import { AuditLog } from "@/components/app/AuditLog";
import { CreateTeamButton } from "@/components/app/CreateTeamButton";
import { TeamData } from "@/components/app/TeamData";
import { TeamManager } from "@/components/app/TeamManager";
import { TeamMark } from "@/components/app/TeamMark";
import { apiGet } from "@/lib/api";
import { getMembers, ROLE_LABEL } from "@/lib/team";

export const metadata: Metadata = { title: "Team · Detectline" };

/**
 * The selected team's members, invitations and team settings. On a personal account: account
 * settings and API keys, with a "create a team" note instead of members and invitations.
 */
export default async function TeamPage() {
  const [view, projectList] = await Promise.all([
    getMembers(),
    apiGet<{ repos: { id: number; fullName: string }[] }>("/me/projects"),
  ]);
  const projects = projectList?.repos ?? [];
  if (!view) {
    return (
      <p className="notice notice--warn" role="alert">
        Couldn&apos;t load the team. Reload the page to try again.
      </p>
    );
  }
  if (view.team.personal) {
    return (
      <>
        <header className="page__head teamhead">
          <TeamMark name={view.team.name} logoUrl={null} size="lg" />
          <div>
            <h1>Personal account</h1>
            <p>Only you can use this account&apos;s projects, test runs and API keys.</p>
          </div>
        </header>
        <section className="card card--row">
          <div>
            <h2>Work with others</h2>
            <p className="card__note">
              Create a team to invite people. A team has its own Anthropic key, projects, test runs
              and API keys, separate from your personal account. Switch between them from the menu
              at the top left.
            </p>
          </div>
          <CreateTeamButton />
        </section>
        <TeamManager view={view} />
        <ApiKeys canManage={view.permissions.manageSpending} projects={projects} />
        <TeamData isOwner={view.me.role === "owner"} personal />
      </>
    );
  }
  return (
    <>
      <header className="page__head teamhead">
        <TeamMark name={view.team.name} logoUrl={view.team.logoUrl} size="lg" />
        <div>
          <h1>{view.team.name}</h1>
          {view.team.description && <p className="teamhead__desc">{view.team.description}</p>}
          <p>
            You&apos;re {view.me.role === "owner" ? "the" : "a"}{" "}
            {ROLE_LABEL[view.me.role].toLowerCase()} of this team. Everyone on it shares its
            projects and test runs.
          </p>
        </div>
      </header>
      <TeamManager view={view} />
      <ApiKeys canManage={view.permissions.manageSpending} projects={projects} />
      <TeamData isOwner={view.me.role === "owner"} />
      {/* Audit log only for owners and moderators */}
      {view.permissions.invite && <AuditLog />}
    </>
  );
}
