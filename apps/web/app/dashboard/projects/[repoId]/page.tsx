import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { AppPages } from "@/components/app/AppPages";
import { Coverage } from "@/components/app/Coverage";
import { FlakyChecks } from "@/components/app/FlakyChecks";
import { KnownBugs } from "@/components/app/KnownBugs";
import { PreviewAccess } from "@/components/app/PreviewAccess";
import { ProjectNotes } from "@/components/app/ProjectNotes";
import { SavedFlows } from "@/components/app/SavedFlows";
import { ScheduledTests } from "@/components/app/ScheduledTests";
import { getCoverage, getPreviewAccess, getProject } from "@/lib/account-data";
import { getPermissions } from "@/lib/team";

export const metadata: Metadata = { title: "Project · Detectline" };

/**
 * One repository: preview access (Vercel token, test accounts) and project notes. Owners and
 * moderators change settings and notes; members can view them and mark problems as "false alarm".
 */
export default async function ProjectPage({ params }: { params: Promise<{ repoId: string }> }) {
  const { repoId } = await params;
  const [project, access, coverage, permissions] = await Promise.all([
    getProject(repoId),
    getPreviewAccess(repoId),
    getCoverage(repoId),
    getPermissions(),
  ]);
  if (!project) notFound();
  const readOnly = !permissions.projectSettings;

  return (
    <>
      <Link href="/dashboard/projects" className="backlink">
        ← Projects
      </Link>
      <header className="page__head">
        <div>
          <h1>{project.repo.fullName}</h1>
          <p>How Detectline reaches your previews, and what it knows about this repository.</p>
        </div>
      </header>
      {readOnly && (
        <p className="notice notice--warn" role="status">
          Only the team owner and moderators can change these settings. You can still mark bugs as
          false alarms.
        </p>
      )}
      {access && (
        <fieldset className="readonly" disabled={readOnly}>
          <PreviewAccess repoId={project.repo.id} access={access} />
        </fieldset>
      )}
      <h2 className="section-title">Saved flows</h2>
      <fieldset className="readonly" disabled={readOnly}>
        <SavedFlows repoId={project.repo.id} />
      </fieldset>
      <h2 className="section-title">Live site</h2>
      <fieldset className="readonly" disabled={readOnly}>
        <ScheduledTests repoId={project.repo.id} />
      </fieldset>
      {coverage && (
        <>
          <h2 className="section-title">Coverage</h2>
          <Coverage coverage={coverage} />
        </>
      )}
      <h2 className="section-title">Bugs</h2>
      <KnownBugs
        repoId={project.repo.id}
        fullName={project.repo.fullName}
        bugs={project.bugs ?? []}
      />
      <FlakyChecks flaky={project.flaky ?? []} />
      <h2 className="section-title">Pages</h2>
      <fieldset className="readonly" disabled={readOnly}>
        <AppPages repoId={project.repo.id} pages={project.pages ?? []} />
      </fieldset>
      <h2 className="section-title">Project notes</h2>
      <fieldset className="readonly" disabled={readOnly}>
        <ProjectNotes
          repoId={project.repo.id}
          fullName={project.repo.fullName}
          notes={project.notes}
        />
      </fieldset>
    </>
  );
}
