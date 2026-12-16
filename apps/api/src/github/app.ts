/**
 * GitHub App client.
 *
 * - githubApp.webhooks: verifies incoming event signatures and dispatches them to handlers by type.
 * - githubApp.getInstallationOctokit(installationId): returns a client that calls the GitHub API with
 *   that installation's short-lived token. The library fetches the token itself (App JWT -> POST
 *   /app/installations/{id}/access_tokens) and caches it until it expires.
 *
 * null without GITHUB_APP_ID, the private key and GITHUB_WEBHOOK_SECRET, and the webhook endpoint is off.
 */
import { App } from "@octokit/app";
import { Octokit } from "@octokit/core";
import { env } from "../env";

export const githubApp = env.githubEnabled
  ? new App({
      appId: env.github.appId,
      privateKey: env.github.privateKey,
      webhooks: { secret: env.github.webhookSecret },
      Octokit: Octokit.defaults({ baseUrl: env.github.apiUrl }),
    })
  : null;

/**
 * May this installation start tests? GITHUB_ALLOWED_INSTALLATIONS limits it to a list (a private
 * server, a closed beta); empty allows every installation.
 */
export function isAllowedInstallation(installationId: number | undefined): boolean {
  if (installationId === undefined) return false;
  const allowed = env.github.allowedInstallations;
  return allowed.length === 0 || allowed.includes(installationId);
}

/** API client for an installation. Not called without githubApp (handlers aren't registered at all). */
export function installationOctokit(installationId: number) {
  if (!githubApp) throw new Error("GitHub App isn't configured");
  return githubApp.getInstallationOctokit(installationId);
}

export type InstallationOctokit = Awaited<ReturnType<typeof installationOctokit>>;
