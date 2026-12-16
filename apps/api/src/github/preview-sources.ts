/**
 * Sources for finding the preview URL (through the GitHub API). A pure module: no env or database,
 * split out of pr-detection.ts so it can be unit tested.
 *
 * Order: GitHub deployments (Vercel, Netlify, Render), Netlify's commit status, and PR comments from
 * the Vercel and Cloudflare (Pages / Workers) bots.
 */
interface GhRequest {
  request: (route: string, params: Record<string, unknown>) => Promise<{ data: unknown }>;
}

function splitRepo(fullName: string) {
  const [owner = "", repo = ""] = fullName.split("/");
  return { owner, repo };
}

export interface DeploymentLike {
  environment?: string | null;
  production_environment?: boolean;
}

/** Production or a permanent environment? Only previews are tested. */
export function isProductionDeployment(d: DeploymentLike): boolean {
  if (d.production_environment === true) return true;
  // Vercel's environment name looks like "Production – project-name"; Netlify's is "production".
  return /^(production|prod)\b/i.test((d.environment ?? "").trim());
}

// The row in the Vercel bot's PR comment: "| **project** | ✅ Ready (...) | [Visit Preview](https://...) |"
// New format: "| project | [Ready](...) | [Preview](https://...) |"
const VERCEL_ROW_RE = /^\|.*\bReady\b.*$/gim;
const PREVIEW_LINK_RE = /\[(?:Visit )?Preview\]\((https?:\/\/[^)\s]+)\)/i;

/**
 * Extracts the ready preview URL from the Vercel bot's PR comment. With several projects
 * (monorepo) returns the first ready one. null if none.
 */
export function parseVercelComment(body: string): string | null {
  for (const row of body.match(VERCEL_ROW_RE) ?? []) {
    const m = row.match(PREVIEW_LINK_RE);
    if (m?.[1]) return m[1];
  }
  return null;
}

interface StatusLike {
  context: string;
  state: string;
  target_url?: string | null;
  created_at?: string;
}

/** The latest commit status per context (GitHub lists newest first). */
function latestByContext(statuses: StatusLike[]): Map<string, StatusLike> {
  const out = new Map<string, StatusLike>();
  for (const s of statuses) if (!out.has(s.context)) out.set(s.context, s);
  return out;
}

export const VERCEL_BOT = "vercel[bot]";
/** Cloudflare's GitHub app (Pages and Workers Builds); formerly cloudflare-pages[bot]. */
export const CLOUDFLARE_BOTS = ["cloudflare-workers-and-pages[bot]", "cloudflare-pages[bot]"];
export const isCloudflareBot = (login: string | undefined | null) =>
  !!login && CLOUDFLARE_BOTS.includes(login);

const CLOUDFLARE_HOST_RE = /\.(?:pages|workers)\.dev$/i;
const CF_SUCCESS_RE = /deploy(?:ment)?\s+successful/i;
const CF_URL = String.raw`https:\/\/[^\s'"<>()|\]]+`;
const CF_LABEL = String.raw`(?:Commit |Branch )?Preview URL`;
// Workers: the label is the link text and comes after the URL:
// "<a href='https://…'>Commit Preview URL</a>" or "[Commit Preview URL](https://…)"
const CF_LINK_RE = new RegExp(
  String.raw`<a\s+href=['"](${CF_URL})['"][^>]*>\s*(${CF_LABEL})\s*</a>|\[(${CF_LABEL})\]\((${CF_URL})\)`,
  "gi",
);
// Pages: the label ends with a colon and the URL follows it:
// "<strong>Preview URL:</strong></td><td><a href='https://…'>". The colon is required: the
// "| Preview URL |" in the Workers table header doesn't count as a label.
const CF_LABEL_RE = new RegExp(String.raw`(${CF_LABEL}):[\s\S]{0,300}?(${CF_URL})`, "gi");

/** Cells of a markdown table row (leading and trailing | dropped). */
const tableCells = (row: string) =>
  row
    .trim()
    .replace(/^\||\|$/g, "")
    .split("|")
    .map((c) => c.trim());

/**
 * The commit the comment is for (short sha). Pages: "Latest commit: <code>abc1234</code>".
 * Workers: the cell in the "Latest Commit" column of the markdown table, on the successful row.
 */
function cloudflareCommit(body: string): string | undefined {
  const pages = body.match(/Latest commit:[\s\S]{0,120}?\b([0-9a-f]{7,40})\b/i)?.[1];
  if (pages) return pages;
  const lines = body.split(/\r?\n/);
  const header = lines.findIndex((l) => /^\s*\|.*\|\s*Latest Commit\s*\|/i.test(l));
  if (header < 0) return undefined;
  const col = tableCells(lines[header]!).findIndex((c) => /^Latest Commit$/i.test(c));
  for (const line of lines.slice(header + 1)) {
    if (!line.trim().startsWith("|")) break;
    if (!CF_SUCCESS_RE.test(line)) continue;
    const cell = tableCells(line)[col] ?? "";
    return /^[0-9a-f]{7,40}$/i.test(cell) ? cell : undefined;
  }
  return undefined;
}

/**
 * Workers' new "Preview Deployments by commit" comment: one row per commit (newest first). A row
 * has the status ("Build: Success ✅ / Deployment: Success ✅"), the commit-specific URL and the
 * commit. With a commit given only its row is checked: null if there's no row (not built yet) or
 * it isn't successful; an older commit's URL is never returned.
 */
function parseCloudflarePreviewTable(body: string, sha?: string): string | null {
  const tbody = body.split(/<tbody>/i)[1]?.split(/<\/tbody>/i)[0] ?? "";
  for (const tr of tbody.split(/<tr>/i).slice(1)) {
    const cells = [...tr.matchAll(/<td>([\s\S]*?)<\/td>/gi)].map((m) => m[1]!);
    const [status = "", deployment = "", commitCell = ""] = cells;
    const commit = commitCell.replace(/<[^>]+>/g, "").trim();
    if (!/^[0-9a-f]{7,40}$/i.test(commit)) continue;
    if (sha && !sha.toLowerCase().startsWith(commit.toLowerCase())) continue;
    const url = deployment.match(new RegExp(String.raw`href=['"](${CF_URL})['"]`, "i"))?.[1];
    const ok = /Deployment:\s*(?:<\/b>)?\s*Success/i.test(status) && url && isCloudflareHost(url);
    if (ok) return url;
    if (sha) return null; // this commit's row: building, failed or skipped
  }
  return null;
}

const isCloudflareHost = (url: string) => {
  try {
    return CLOUDFLARE_HOST_RE.test(new URL(url).hostname);
  } catch {
    return false;
  }
};

/** Label priority: commit-specific URL, Pages' "Preview URL", then the latest branch URL. */
const labelRank = (label: string) => (/^commit/i.test(label) ? 0 : /^branch/i.test(label) ? 2 : 1);

/**
 * Extracts the ready preview URL from the Cloudflare bot's PR comment. The comment is updated on
 * every commit: null if it doesn't say "Deploy(ment) successful" (building, error) or the commit in
 * the comment isn't the given one. The commit-specific URL is preferred over the branch URL; only
 * *.pages.dev and *.workers.dev URLs are accepted.
 */
export function parseCloudflareComment(body: string, sha?: string): string | null {
  if (/Preview Deployments by commit/i.test(body)) return parseCloudflarePreviewTable(body, sha);
  if (!CF_SUCCESS_RE.test(body)) return null;
  if (sha) {
    // If no commit is found (the bot's format changed) the URL is still accepted
    const commit = cloudflareCommit(body);
    if (commit && !sha.toLowerCase().startsWith(commit.toLowerCase())) return null;
  }
  const found: { url: string; rank: number }[] = [];
  for (const m of body.matchAll(CF_LINK_RE)) {
    found.push(
      m[1] ? { url: m[1], rank: labelRank(m[2]!) } : { url: m[4]!, rank: labelRank(m[3]!) },
    );
  }
  for (const m of body.matchAll(CF_LABEL_RE)) found.push({ url: m[2]!, rank: labelRank(m[1]!) });
  let best: { url: string; rank: number } | null = null;
  for (const f of found) {
    if (isCloudflareHost(f.url) && (!best || f.rank < best.rank)) best = f;
  }
  return best?.url ?? null;
}

type IssueComment = { user?: { login?: string } | null; body?: string };

/** PR comments (at most 100, oldest first). */
async function prComments(gh: GhRequest, fullName: string, prNumber: number) {
  const { owner, repo } = splitRepo(fullName);
  const res = await gh.request("GET /repos/{owner}/{repo}/issues/{issue_number}/comments", {
    owner,
    repo,
    issue_number: prNumber,
    per_page: 100,
  });
  return res.data as unknown as IssueComment[];
}

const lastBody = (comments: IssueComment[], match: (login?: string) => boolean) => {
  const mine = comments.filter((c) => match(c.user?.login));
  return mine.length ? (mine[mine.length - 1]!.body ?? "") : null;
};

/**
 * The commit's ready preview URL (or null). Checked in order:
 *   1. GitHub deployments (when Vercel's and Netlify's "deployment" events are on)
 *   2. Commit status: Netlify's deploy-preview status gives the preview URL directly
 *   3. The Cloudflare bot's PR comment ("Deploy successful" and this commit's Preview URL)
 *   4. The Vercel bot's PR comment (the "Visit Preview" link). If the commit has a Vercel
 *      status that isn't successful (still building) we wait.
 */
export async function findPreviewForSha(
  gh: GhRequest,
  fullName: string,
  sha: string,
  prNumber?: number,
) {
  const { owner, repo } = splitRepo(fullName);
  const deployments = await gh.request("GET /repos/{owner}/{repo}/deployments", {
    owner,
    repo,
    sha,
    per_page: 20,
  });
  for (const d of deployments.data as (DeploymentLike & { id: number })[]) {
    if (isProductionDeployment(d)) continue;
    const statuses = await gh.request(
      "GET /repos/{owner}/{repo}/deployments/{deployment_id}/statuses",
      { owner, repo, deployment_id: Number(d.id), per_page: 1 },
    );
    const latest = (
      statuses.data as unknown as { state: string; environment_url?: string; target_url?: string }[]
    )[0];
    if (latest?.state === "success") return latest.environment_url || latest.target_url || null;
  }

  // Without the "Commit statuses" permission on the GitHub App this request returns 403: then only comments are checked
  const statuses = await gh
    .request("GET /repos/{owner}/{repo}/commits/{ref}/statuses", {
      owner,
      repo,
      ref: sha,
      per_page: 100,
    })
    .then((r) => r.data as StatusLike[])
    .catch(() => [] as StatusLike[]);
  const latest = latestByContext(statuses);

  for (const st of latest.values()) {
    if (!/netlify/i.test(st.context) || st.state !== "success" || !st.target_url) continue;
    try {
      const host = new URL(st.target_url).hostname;
      if (/--.+\.netlify\.app$/i.test(host)) return st.target_url;
    } catch {
      // invalid URL: skip
    }
  }

  if (prNumber === undefined) return null;
  const comments = await prComments(gh, fullName, prNumber).catch(() => [] as IssueComment[]);

  // Cloudflare Pages / Workers: each project opens its own comment and updates it per commit.
  // Checked newest first: one project still building doesn't hide one that's ready.
  const cfComments = comments.filter((c) => isCloudflareBot(c.user?.login));
  for (const c of cfComments.reverse()) {
    const cfUrl = parseCloudflareComment(c.body ?? "", sha);
    if (cfUrl) return cfUrl;
  }

  const vercel = [...latest.values()].filter((st) => /^vercel\b/i.test(st.context));
  if (vercel.length && !vercel.some((st) => st.state === "success")) return null; // derleniyor
  const comment = lastBody(comments, (l) => l === VERCEL_BOT);
  return comment ? parseVercelComment(comment) : null;
}
