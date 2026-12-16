/**
 * Opening an issue from a test that found a problem (in the project's tracker: GitHub Issues, Linear, Jira).
 *
 *   POST /me/runs/:id/issue   open the issue; returns the existing one if already opened. Any team member can.
 *
 * One issue per test: the run row is first claimed with "pending", so two concurrent clicks don't open
 * two issues. If the tracker errors the claim is rolled back.
 */
import type { FastifyInstance } from "fastify";
import { and, eq, isNull } from "drizzle-orm";
import { db } from "../db/client";
import { githubRepos, repoSettings, runs } from "../db/schema";
import { env } from "../env";
import { installationOctokit } from "../github/app";
import { issueContent } from "../issues/content";
import {
  TRACKER_LABEL,
  TrackerError,
  createGithubIssue,
  createJiraIssue,
  createLinearIssue,
  type CreatedIssue,
  type IssueTracker,
} from "../issues/trackers";
import { decryptSecret } from "../secrets";
import { audit } from "../teams/audit";
import { fromOwnSite, requireTeam } from "../teams/context";
import { jiraTokenContext, linearKeyContext } from "./access";

const PENDING = "pending";

type Settings = typeof repoSettings.$inferSelect;

/** Opens an issue in the project's tracker. */
async function createIn(
  tracker: IssueTracker,
  s: Settings,
  run: typeof runs.$inferSelect,
): Promise<CreatedIssue> {
  const content = issueContent(run, env.webOrigin);
  switch (tracker) {
    case "github": {
      // Scheduled test runs have no installation: the repository's installation is used
      const [repo] = await db
        .select({ installationId: githubRepos.installationId, fullName: githubRepos.fullName })
        .from(githubRepos)
        .where(eq(githubRepos.id, s.repoId));
      const installationId = run.installationId ?? repo?.installationId;
      const fullName = run.repoFullName ?? repo?.fullName;
      if (!installationId || !fullName) throw new TrackerError("github_unavailable");
      const gh = await installationOctokit(installationId);
      return createGithubIssue(gh as never, fullName, content);
    }
    case "linear":
      return createLinearIssue(
        decryptSecret(s.linearKeyEnc!, linearKeyContext(s.repoId)),
        s.linearTeamKey!,
        content,
      );
    case "jira":
      return createJiraIssue(
        {
          site: s.jiraSite!,
          email: s.jiraEmail!,
          apiToken: decryptSecret(s.jiraTokenEnc!, jiraTokenContext(s.repoId)),
          projectKey: s.jiraProjectKey!,
        },
        content,
      );
  }
}

export async function issueRoutes(app: FastifyInstance) {
  app.post<{ Params: { id: string } }>(
    "/me/runs/:id/issue",
    { preHandler: requireTeam },
    async (req, reply) => {
      if (!fromOwnSite(req)) return reply.code(403).send({ error: "forbidden" });
      if (!/^[0-9a-f-]{36}$/i.test(req.params.id))
        return reply.code(404).send({ error: "not_found" });
      const [run] = await db
        .select()
        .from(runs)
        .where(and(eq(runs.id, req.params.id), eq(runs.teamId, req.team!.id)));
      if (!run) return reply.code(404).send({ error: "not_found" });
      if (run.status !== "failed") return reply.code(409).send({ error: "not_failed" });
      if (run.issueUrl && run.issueUrl !== PENDING) {
        return { url: run.issueUrl, key: run.issueKey, existing: true };
      }
      const [s] = run.repoId
        ? await db.select().from(repoSettings).where(eq(repoSettings.repoId, run.repoId))
        : [];
      const tracker = s?.issueTracker as IssueTracker | null | undefined;
      if (!s || !tracker) return reply.code(409).send({ error: "no_tracker" });

      // Claim it: a concurrent second request returns without waiting
      const [claimed] = await db
        .update(runs)
        .set({ issueUrl: PENDING })
        .where(and(eq(runs.id, run.id), isNull(runs.issueUrl)))
        .returning({ id: runs.id });
      if (!claimed) return reply.code(409).send({ error: "in_progress" });

      let issue: CreatedIssue;
      try {
        issue = await createIn(tracker, s, run);
      } catch (err) {
        await db
          .update(runs)
          .set({ issueUrl: null })
          .where(and(eq(runs.id, run.id), eq(runs.issueUrl, PENDING)));
        if (err instanceof TrackerError) {
          req.log.warn(
            { run: run.id, tracker, code: err.code, msg: err.message },
            "Couldn't open the issue",
          );
          return reply.code(502).send({ error: err.code });
        }
        throw err;
      }
      await db
        .update(runs)
        .set({ issueUrl: issue.url, issueKey: issue.key })
        .where(eq(runs.id, run.id));
      await audit({
        teamId: req.team!.id,
        actor: req.user!,
        action: "issue.created",
        target: issue.key,
        details: { tracker: TRACKER_LABEL[tracker], runId: run.id },
      });
      return { url: issue.url, key: issue.key, existing: false };
    },
  );
}
