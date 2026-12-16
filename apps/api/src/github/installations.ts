/**
 * Installation events: updates the github_installations and github_repos tables when the App is
 * installed on an account, uninstalled, or its repository list changes.
 *
 * Events and fields read:
 *   installation.created / new_permissions_accepted -> installation.id, installation.account, repositories[]
 *   installation.deleted                             -> the installation is deleted (repositories cascade)
 *   installation.suspend / unsuspend                 -> suspended_at
 *   installation_repositories.added / removed        -> repositories_added[], repositories_removed[]
 */
import { eq, inArray, sql } from "drizzle-orm";
import { db } from "../db/client";
import { githubInstallations, githubRepos } from "../db/schema";
import { githubApp } from "./app";

interface InstallationLike {
  id: number;
  account?: { login?: string; slug?: string; type?: string } | null;
  target_type?: string;
}

interface RepoLike {
  id: number;
  full_name: string;
}

/** Writes or updates the installation and its repositories in the database. */
async function upsertInstallation(installation: InstallationLike, repos: RepoLike[]) {
  const account = installation.account ?? {};
  const values = {
    id: installation.id,
    accountLogin: account.login ?? account.slug ?? "unknown",
    accountType: account.type ?? installation.target_type ?? "unknown",
  };

  await db.transaction(async (tx) => {
    await tx
      .insert(githubInstallations)
      .values(values)
      .onConflictDoUpdate({
        target: githubInstallations.id,
        set: { ...values, suspendedAt: null, updatedAt: new Date() },
      });
    await upsertRepos(tx, installation.id, repos);
  });
}

/** Adds/updates the installation's repository list. */
async function upsertRepos(
  tx: Pick<typeof db, "insert">,
  installationId: number,
  repos: RepoLike[],
) {
  if (repos.length === 0) return;
  await tx
    .insert(githubRepos)
    .values(repos.map((r) => ({ id: r.id, installationId, fullName: r.full_name })))
    .onConflictDoUpdate({
      target: githubRepos.id,
      set: { installationId: sql`excluded.installation_id`, fullName: sql`excluded.full_name` },
    });
}

/** Wires up installation and installation_repositories events. */
export function registerInstallationHandlers() {
  if (!githubApp) return;

  githubApp.webhooks.on("installation", async ({ payload }) => {
    const installation = payload.installation as InstallationLike;
    switch (payload.action) {
      case "created":
      case "new_permissions_accepted":
        await upsertInstallation(installation, (payload.repositories ?? []) as RepoLike[]);
        break;
      case "deleted":
        await db.delete(githubInstallations).where(eq(githubInstallations.id, installation.id));
        break;
      case "suspend":
      case "unsuspend":
        await db
          .update(githubInstallations)
          .set({
            suspendedAt: payload.action === "suspend" ? new Date() : null,
            updatedAt: new Date(),
          })
          .where(eq(githubInstallations.id, installation.id));
        break;
    }
  });

  githubApp.webhooks.on("installation_repositories", async ({ payload }) => {
    const installation = payload.installation as InstallationLike;
    // If there's no installation row (e.g. installed before the App webhook was on) create it first
    await upsertInstallation(installation, payload.repositories_added as RepoLike[]);
    const removed = (payload.repositories_removed as RepoLike[]).map((r) => r.id);
    if (removed.length > 0) {
      await db.delete(githubRepos).where(inArray(githubRepos.id, removed));
    }
  });
}
