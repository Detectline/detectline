/**
 * Opening issues: GitHub Issues, Linear and Jira Cloud.
 *
 * - GitHub: in the run's PR repository, with the Detectline GitHub App (the App needs the "Issues:
 *   Read and write" permission; otherwise GitHub returns 403 and the user is told so).
 * - Linear: the team's personal API key and team key (e.g. ENG). The key is stored encrypted.
 * - Jira Cloud: site (only https://<name>.atlassian.net), the account's email, an API token
 *   (encrypted) and the project key (e.g. SHOP). Type "Bug" first, "Task" if the project lacks it.
 *
 * Jira is the only place requests go to a user-entered address: only atlassian.net subdomains are
 * allowed (SSRF). Every request is cut off after 10 seconds.
 */
import type { IssueContent } from "./content";

export const ISSUE_TRACKERS = ["github", "linear", "jira"] as const;
export type IssueTracker = (typeof ISSUE_TRACKERS)[number];

export const TRACKER_LABEL: Record<IssueTracker, string> = {
  github: "GitHub Issues",
  linear: "Linear",
  jira: "Jira",
};

/** https://acme.atlassian.net (no trailing /) */
export const JIRA_SITE_RE = /^https:\/\/[a-z0-9][a-z0-9-]{0,62}\.atlassian\.net$/;
/** Jira project key: starts with an uppercase letter (e.g. SHOP, WEB2) */
export const JIRA_PROJECT_RE = /^[A-Z][A-Z0-9_]{1,19}$/;
/** Linear team key (e.g. ENG) */
export const LINEAR_TEAM_RE = /^[A-Za-z0-9]{1,10}$/;

const TIMEOUT_MS = 10_000;

export class TrackerError extends Error {
  constructor(
    readonly code:
      | "github_permission"
      | "github_unavailable"
      | "linear_auth"
      | "linear_team"
      | "linear_failed"
      | "jira_auth"
      | "jira_project"
      | "jira_failed",
    message?: string,
  ) {
    super(message ?? code);
  }
}

export interface CreatedIssue {
  url: string;
  /** #12, ENG-42, SHOP-7 */
  key: string;
}

type Fetch = typeof fetch;

async function call(f: Fetch, url: string, init: RequestInit): Promise<Response> {
  return f(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS), redirect: "error" });
}

/** GitHub Issues: in the run's repository (with the App installation's permissions). */
export async function createGithubIssue(
  gh: { request: (route: string, params: Record<string, unknown>) => Promise<{ data: unknown }> },
  repoFullName: string,
  content: IssueContent,
): Promise<CreatedIssue> {
  const [owner, repo] = repoFullName.split("/");
  try {
    const res = await gh.request("POST /repos/{owner}/{repo}/issues", {
      owner,
      repo,
      title: content.title,
      body: content.markdown,
    });
    const data = res.data as { html_url: string; number: number };
    return { url: data.html_url, key: `#${data.number}` };
  } catch (err) {
    const status = (err as { status?: number }).status;
    if (status === 403 || status === 404) throw new TrackerError("github_permission");
    if (status === 410) throw new TrackerError("github_unavailable", "Issues are turned off");
    throw err;
  }
}

/** Linear: the team id is found from the team key and the issue opens in that team. */
export async function createLinearIssue(
  apiKey: string,
  teamKey: string,
  content: IssueContent,
  f: Fetch = fetch,
): Promise<CreatedIssue> {
  const gql = async (query: string, variables: Record<string, unknown>) => {
    const res = await call(f, "https://api.linear.app/graphql", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: apiKey },
      body: JSON.stringify({ query, variables }),
    });
    if (res.status === 401 || res.status === 403) throw new TrackerError("linear_auth");
    const body = (await res.json().catch(() => null)) as {
      data?: Record<string, unknown>;
      errors?: { message?: string; extensions?: { type?: string } }[];
    } | null;
    if (body?.errors?.length) {
      const e = body.errors[0]!;
      if (/auth/i.test(e.extensions?.type ?? "") || /authenticat/i.test(e.message ?? ""))
        throw new TrackerError("linear_auth");
      throw new TrackerError("linear_failed", e.message);
    }
    if (!res.ok || !body?.data) throw new TrackerError("linear_failed", `HTTP ${res.status}`);
    return body.data;
  };
  const teams = (await gql(
    "query Team($key: String!) { teams(filter: { key: { eq: $key } }) { nodes { id } } }",
    { key: teamKey.toUpperCase() },
  )) as { teams?: { nodes?: { id: string }[] } };
  const teamId = teams.teams?.nodes?.[0]?.id;
  if (!teamId) throw new TrackerError("linear_team");
  const created = (await gql(
    "mutation Create($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { url identifier } } }",
    { input: { teamId, title: content.title, description: content.markdown } },
  )) as { issueCreate?: { success?: boolean; issue?: { url: string; identifier: string } } };
  const issue = created.issueCreate?.issue;
  if (!created.issueCreate?.success || !issue) throw new TrackerError("linear_failed");
  return { url: issue.url, key: issue.identifier };
}

/** Jira Cloud (REST API v2: the description goes as plain text). */
export async function createJiraIssue(
  cfg: { site: string; email: string; apiToken: string; projectKey: string },
  content: IssueContent,
  f: Fetch = fetch,
): Promise<CreatedIssue> {
  if (!JIRA_SITE_RE.test(cfg.site)) throw new TrackerError("jira_failed", "invalid site");
  const auth = Buffer.from(`${cfg.email}:${cfg.apiToken}`).toString("base64");
  const post = (issueType: string) =>
    call(f, `${cfg.site}/rest/api/2/issue`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        authorization: `Basic ${auth}`,
      },
      body: JSON.stringify({
        fields: {
          project: { key: cfg.projectKey },
          summary: content.title,
          description: content.plain,
          issuetype: { name: issueType },
        },
      }),
    });
  let res = await post("Bug");
  let body = (await res.json().catch(() => null)) as {
    key?: string;
    errors?: Record<string, string>;
    errorMessages?: string[];
  } | null;
  // "Task" if the project has no "Bug" type
  if (res.status === 400 && body?.errors?.issuetype) {
    res = await post("Task");
    body = (await res.json().catch(() => null)) as typeof body;
  }
  if (res.status === 401 || res.status === 403) throw new TrackerError("jira_auth");
  if (res.status === 400 && body?.errors?.project) throw new TrackerError("jira_project");
  if (!res.ok || !body?.key) {
    const msg = body?.errorMessages?.[0] ?? Object.values(body?.errors ?? {})[0];
    throw new TrackerError("jira_failed", msg ?? `HTTP ${res.status}`);
  }
  return { url: `${cfg.site}/browse/${body.key}`, key: body.key };
}
