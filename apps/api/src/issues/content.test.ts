import assert from "node:assert/strict";
import { describe, it } from "node:test";

// run-report reads env: placeholder values for the test (no database connection)
for (const [k, v] of Object.entries({
  DATABASE_URL: "postgres://localhost:5432/unused",
  REDIS_URL: "redis://localhost:6379",
  INTERNAL_API_TOKEN: "test",
  BETTER_AUTH_SECRET: "x".repeat(32),
}))
  process.env[k] ??= v;
const { issueContent } = await import("./content");
const { createGithubIssue, createJiraIssue, createLinearIssue, TrackerError } =
  await import("./trackers");

const run = {
  id: "0b6f2c1e-1111-4222-8333-444455556666",
  status: "failed",
  summary: "The cart total ignores the discount. Everything else worked.",
  baseUrl: "https://shop-git-fix.vercel.app",
  flowName: "Preview check",
  repoFullName: "acme/shop",
  prNumber: 12,
  headSha: "abcdef1234567",
  device: "galaxy_s24",
  steps: [
    { index: 0, action: "goto", input: { url: "/" }, detail: "ok", ok: true },
    {
      index: 1,
      action: "check_amount",
      input: { label: "Total", formula: "subtotal - discount" },
      detail: "Error: expected 90.00, page shows 100.00",
      ok: false,
      page: "/cart",
    },
    {
      index: 2,
      action: "check_amount",
      input: { label: "Total", formula: "subtotal - discount" },
      detail: "Error: expected 90.00, page shows 100.00",
      ok: false,
      page: "/cart",
    },
    { index: 3, action: "finish", input: {}, detail: "x", ok: false },
  ],
};
const content = issueContent(run, "https://detectline.ai");

describe("issue content", () => {
  it("the title is the summary's first sentence; the body has what's broken, where, steps and a link", () => {
    assert.equal(content.title, "Detectline: The cart total ignores the discount");
    assert.match(content.markdown, /- Device: Galaxy S24/);
    assert.match(content.markdown, /- Pull request: https:\/\/github\.com\/acme\/shop\/pull\/12/);
    assert.match(
      content.markdown,
      /- Check "Total" = subtotal - discount on `\/cart`: expected 90\.00, page shows 100\.00/,
    );
    assert.equal(
      content.markdown.match(/on `\/cart`: expected/g)?.length,
      1,
      "repeated once",
    );
    assert.match(
      content.markdown,
      /\[Open the test in Detectline\]\(https:\/\/detectline\.ai\/dashboard\/runs\/0b6f2c1e/,
    );
    assert.doesNotMatch(content.plain, /\*\*|\]\(/, "Jira text isn't Markdown");
    assert.match(content.plain, /What failed:/);
  });

  it("without a summary the title is the first failed check", () => {
    const c = issueContent({ ...run, summary: null }, "https://detectline.ai");
    assert.equal(c.title, 'Detectline: Check "Total" = subtotal - discount on /cart');
  });
});

describe("issue trackers", () => {
  it("GitHub: opens in the repository; a clear error without permission", async () => {
    const calls: unknown[] = [];
    const gh = {
      request: async (route: string, params: Record<string, unknown>) => {
        calls.push([route, params]);
        return { data: { html_url: "https://github.com/acme/shop/issues/7", number: 7 } };
      },
    };
    assert.deepEqual(await createGithubIssue(gh, "acme/shop", content), {
      url: "https://github.com/acme/shop/issues/7",
      key: "#7",
    });
    assert.equal((calls[0] as [string, { owner: string; repo: string }])[1].repo, "shop");
    const denied = {
      request: async () => {
        throw Object.assign(new Error("Resource not accessible by integration"), { status: 403 });
      },
    };
    await assert.rejects(createGithubIssue(denied, "acme/shop", content), (e: unknown) => {
      return e instanceof TrackerError && e.code === "github_permission";
    });
  });

  it("Linear: finds the team from the team key and opens the issue; key and team errors", async () => {
    const seen: {
      auth: string | null;
      body: { query: string; variables: Record<string, unknown> };
    }[] = [];
    const ok = (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      seen.push({ auth: new Headers(init.headers).get("authorization"), body });
      if (body.query.includes("teams"))
        return Response.json({ data: { teams: { nodes: [{ id: "team-uuid" }] } } });
      return Response.json({
        data: {
          issueCreate: {
            success: true,
            issue: { url: "https://linear.app/acme/issue/ENG-42", identifier: "ENG-42" },
          },
        },
      });
    }) as typeof fetch;
    assert.deepEqual(await createLinearIssue("lin_api_secret", "eng", content, ok), {
      url: "https://linear.app/acme/issue/ENG-42",
      key: "ENG-42",
    });
    assert.equal(seen[0]!.auth, "lin_api_secret");
    assert.equal(seen[0]!.body.variables.key, "ENG");
    assert.deepEqual(seen[1]!.body.variables.input, {
      teamId: "team-uuid",
      title: content.title,
      description: content.markdown,
    });

    const noTeam = (async () =>
      Response.json({ data: { teams: { nodes: [] } } })) as unknown as typeof fetch;
    await assert.rejects(createLinearIssue("k", "XYZ", content, noTeam), {
      code: "linear_team",
    });
    const badKey = (async () =>
      Response.json(
        {
          errors: [
            { message: "Authentication required", extensions: { type: "authentication error" } },
          ],
        },
        { status: 400 },
      )) as unknown as typeof fetch;
    await assert.rejects(createLinearIssue("k", "ENG", content, badKey), {
      code: "linear_auth",
    });
  });

  it("Jira: Task if there's no Bug; only atlassian.net; permission and project errors", async () => {
    const types: string[] = [];
    let auth = "";
    const f = (async (url: string, init: RequestInit) => {
      assert.equal(url, "https://acme.atlassian.net/rest/api/2/issue");
      auth = new Headers(init.headers).get("authorization") ?? "";
      const t = JSON.parse(String(init.body)).fields.issuetype.name;
      types.push(t);
      if (t === "Bug")
        return Response.json(
          { errors: { issuetype: "Specify a valid issue type" } },
          { status: 400 },
        );
      return Response.json({ key: "SHOP-7" }, { status: 201 });
    }) as typeof fetch;
    const cfg = {
      site: "https://acme.atlassian.net",
      email: "qa@acme.test",
      apiToken: "tok",
      projectKey: "SHOP",
    };
    assert.deepEqual(await createJiraIssue(cfg, content, f), {
      url: "https://acme.atlassian.net/browse/SHOP-7",
      key: "SHOP-7",
    });
    assert.deepEqual(types, ["Bug", "Task"]);
    assert.equal(auth, `Basic ${Buffer.from("qa@acme.test:tok").toString("base64")}`);

    let called = false;
    const never = (async () => {
      called = true;
      return Response.json({});
    }) as unknown as typeof fetch;
    await assert.rejects(
      createJiraIssue({ ...cfg, site: "http://169.254.169.254" }, content, never),
      { code: "jira_failed" },
    );
    assert.equal(called, false, "no requests outside atlassian.net");
    const unauth = (async () => new Response("", { status: 401 })) as unknown as typeof fetch;
    await assert.rejects(createJiraIssue(cfg, content, unauth), { code: "jira_auth" });
    const noProject = (async () =>
      Response.json(
        { errors: { project: "valid project is required" } },
        { status: 400 },
      )) as unknown as typeof fetch;
    await assert.rejects(createJiraIssue(cfg, content, noProject), { code: "jira_project" });
  });
});
