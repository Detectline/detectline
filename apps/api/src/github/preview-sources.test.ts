import assert from "node:assert/strict";
import { test } from "node:test";
import { findPreviewForSha, parseCloudflareComment, parseVercelComment } from "./preview-sources";

const OLD_FORMAT = `[vc]: #abc
**The latest updates on your projects**. Learn more about [Vercel for Git ↗︎](https://vercel.link/github-learn-more)

| Name | Status | Preview | Comments | Updated (UTC) |
| :--- | :----- | :------ | :------- | :------ |
| **shop** | ✅ Ready ([Inspect](https://vercel.com/acme/shop/AbC123)) | [Visit Preview](https://shop-git-feat-coupon-acme.vercel.app) | 💬 [**Add feedback**](https://vercel.live/open-feedback/x) | Nov 21, 2026 11:20am |`;

const NEW_FORMAT = `| Project | Deployment | Preview | Comments | Updated (UTC) |
| :--- | :----- | :------ | :------- | :------ |
| [docs](https://vercel.com/acme/docs) | ![Building](https://vercel.com/static/status/building.svg) [Building](https://vercel.com/acme/docs/1) | | | Nov 21, 2026 11:21am |
| [shop](https://vercel.com/acme/shop) | ![Ready](https://vercel.com/static/status/ready.svg) [Ready](https://vercel.com/acme/shop/2) | [Preview](https://shop-git-feat-acme.vercel.app), [Comment](https://vercel.live/x) | Nov 21, 2026 11:22am |`;

const BUILDING = `| **shop** | 🔄 Building ([Inspect](https://vercel.com/acme/shop/1)) | [Visit Preview](https://shop-git-feat-acme.vercel.app) | | Nov 21 |`;

test("parseVercelComment: old and new bot comment formats", () => {
  assert.equal(parseVercelComment(OLD_FORMAT), "https://shop-git-feat-coupon-acme.vercel.app");
  assert.equal(parseVercelComment(NEW_FORMAT), "https://shop-git-feat-acme.vercel.app");
  assert.equal(parseVercelComment(BUILDING), null);
  assert.equal(parseVercelComment("Thanks for the PR!"), null);
});

/** A client that returns fake GitHub responses by path and parameters. */
function fakeGh(routes: Record<string, unknown>) {
  const calls: string[] = [];
  return {
    calls,
    request: async (route: string) => {
      calls.push(route);
      const key = Object.keys(routes).find((k) => route.includes(k));
      return { data: key ? routes[key] : [] };
    },
  };
}

test("findPreviewForSha: uses the deployment if there is one", async () => {
  const gh = fakeGh({
    "/deployments/{deployment_id}/statuses": [
      { state: "success", environment_url: "https://shop-abc.vercel.app" },
    ],
    "/deployments": [{ id: 1, environment: "Preview – shop" }],
  });
  assert.equal(await findPreviewForSha(gh, "acme/shop", "sha1", 3), "https://shop-abc.vercel.app");
});

test("findPreviewForSha: Netlify deploy-preview status'u", async () => {
  const gh = fakeGh({
    "/commits/{ref}/statuses": [
      {
        context: "netlify/shop/deploy-preview",
        state: "success",
        target_url: "https://deploy-preview-3--shop.netlify.app",
      },
    ],
  });
  assert.equal(
    await findPreviewForSha(gh, "acme/shop", "sha1", 3),
    "https://deploy-preview-3--shop.netlify.app",
  );
});

test("findPreviewForSha: Vercel bot comment, when the status is success", async () => {
  const gh = fakeGh({
    "/commits/{ref}/statuses": [
      { context: "Vercel", state: "success", target_url: "https://vercel.com/acme/shop/x" },
    ],
    "/issues/{issue_number}/comments": [
      { user: { login: "someone" }, body: "[Visit Preview](https://evil.example.com) Ready" },
      { user: { login: "vercel[bot]" }, body: OLD_FORMAT },
    ],
  });
  assert.equal(
    await findPreviewForSha(gh, "acme/shop", "sha1", 3),
    "https://shop-git-feat-coupon-acme.vercel.app",
  );
});

test("findPreviewForSha: waits while Vercel is still building this commit", async () => {
  const gh = fakeGh({
    "/commits/{ref}/statuses": [
      { context: "Vercel", state: "pending" },
      { context: "Vercel", state: "success" }, // older, comes later in the list
    ],
    "/issues/{issue_number}/comments": [{ user: { login: "vercel[bot]" }, body: OLD_FORMAT }],
  });
  assert.equal(await findPreviewForSha(gh, "acme/shop", "sha1", 3), null);
});

test("findPreviewForSha: doesn't look at comments without a PR number", async () => {
  const gh = fakeGh({
    "/issues/{issue_number}/comments": [{ user: { login: "vercel[bot]" }, body: OLD_FORMAT }],
  });
  assert.equal(await findPreviewForSha(gh, "acme/shop", "sha1"), null);
  assert.ok(!gh.calls.some((c) => c.includes("comments")));
});

test("findPreviewForSha: falls back to the comment without status permission (403)", async () => {
  const gh = {
    request: async (route: string) => {
      if (route.includes("/commits/{ref}/statuses"))
        throw Object.assign(new Error("Forbidden"), { status: 403 });
      if (route.includes("/comments"))
        return { data: [{ user: { login: "vercel[bot]" }, body: OLD_FORMAT }] };
      return { data: [] };
    },
  };
  assert.equal(
    await findPreviewForSha(gh, "acme/shop", "sha1", 3),
    "https://shop-git-feat-coupon-acme.vercel.app",
  );
});

// The Cloudflare Pages bot's comment (HTML table)
const CF_PAGES = `## Deploying with &nbsp;<a href="https://pages.dev"><img alt="Cloudflare Pages" src="https://user-images.githubusercontent.com/x.svg" width="16"></a> &nbsp;Cloudflare Pages

<table><tr><td><strong>Latest commit:</strong> </td><td>
<code>1a2b3c4</code>
</td></tr>
<tr><td><strong>Status:</strong></td><td>&nbsp;✅&nbsp; Deploy successful!</td></tr>
<tr><td><strong>Preview URL:</strong></td><td>
<a href='https://373f31e2.shop.pages.dev'>https://373f31e2.shop.pages.dev</a>
</td></tr>
<tr><td><strong>Branch Preview URL:</strong></td><td>
<a href='https://feat-coupon.shop.pages.dev'>https://feat-coupon.shop.pages.dev</a>
</td></tr>
</table>

[View logs](https://dash.cloudflare.com/x/pages/view/shop/373f31e2)`;

// A real comment from the Cloudflare Workers Builds bot: markdown table, URLs as HTML links,
// the label is the link text (after the URL)
const CF_WORKERS = `## Deploying with &nbsp;<a href="https://workers.dev"><img alt="Cloudflare Workers" src="https://workers.cloudflare.com/logo.svg" width="16"></a> &nbsp;Cloudflare Workers
The latest updates on your project. Learn more about [integrating Git with Workers](https://developers.cloudflare.com/workers/ci-cd/builds/git-integration/).

| Status | Name | Latest Commit | Preview URL | Updated (UTC) |
| -|-|-|-|-|
| ✅ Deployment successful! <br>[View logs](https://dash.cloudflare.com/?to=/x/workers/services/view/shop/production/builds/b1) | shop | 9f8e7d6a | <a href='https://5c1e2f3a-shop.acme.workers.dev'>Commit Preview URL</a><br><br><a href='https://feat-shop.acme.workers.dev'>Branch Preview URL</a> | Nov 22 2026, 10:00 AM |`;

// The same comment with markdown links
const CF_WORKERS_MD = `| Status | Name | Latest Commit | Preview URL | Updated (UTC) |
| --- | --- | --- | --- | --- |
| ✅ Deployment successful! [View logs](https://dash.cloudflare.com/x) | shop | 9f8e7d6 | [Commit Preview URL](https://9f8e7d6a-shop.acme.workers.dev) [Branch Preview URL](https://feat-shop.acme.workers.dev) | Nov 22 2026, 10:00 AM |`;

// A Workers build with no preview URL (preview off or production branch)
const CF_WORKERS_NO_PREVIEW = `| Status | Name | Latest Commit | Updated (UTC) |
| -|-|-|-|
| ✅ Deployment successful! <br>[View logs](https://dash.cloudflare.com/?to=/x/workers/services/view/api/production/builds/b2) | api | 7988e8d2 | Nov 22 2026, 01:23 PM |`;

test("parseCloudflareComment: Pages and Workers comments, the commit-specific URL is preferred", () => {
  assert.equal(parseCloudflareComment(CF_PAGES, "1a2b3c4d5e6f"), "https://373f31e2.shop.pages.dev");
  assert.equal(parseCloudflareComment(CF_WORKERS), "https://5c1e2f3a-shop.acme.workers.dev");
  assert.equal(parseCloudflareComment(CF_WORKERS_MD), "https://9f8e7d6a-shop.acme.workers.dev");
  assert.equal(parseCloudflareComment(CF_WORKERS_NO_PREVIEW), null);
  // With only a branch URL, it's used
  assert.equal(
    parseCloudflareComment(CF_WORKERS.replace(/<a href='[^']+'>Commit Preview URL<\/a>/, "")),
    "https://feat-shop.acme.workers.dev",
  );
  // Another commit's comment (the new commit is still building): not used
  assert.equal(parseCloudflareComment(CF_PAGES, "ffffffffffff"), null);
  // Building / failed
  assert.equal(
    parseCloudflareComment(
      CF_PAGES.replace("✅&nbsp; Deploy successful!", "⚡️&nbsp; Deploying..."),
    ),
    null,
  );
  // URLs outside pages.dev / workers.dev aren't accepted
  assert.equal(
    parseCloudflareComment("Deploy successful! Preview URL: https://evil.example/x"),
    null,
  );
});

test("parseCloudflareComment: in the Workers comment the commit is read from the Latest Commit column", () => {
  assert.equal(
    parseCloudflareComment(CF_WORKERS, "9f8e7d6a0b1c2d3e"),
    "https://5c1e2f3a-shop.acme.workers.dev",
  );
  // The comment is still for the previous commit: not the new commit's URL
  assert.equal(parseCloudflareComment(CF_WORKERS, "0123456789abcdef"), null);
  assert.equal(parseCloudflareComment(CF_WORKERS_MD, "0123456789abcdef"), null);
});

// The new Workers comment: one row per commit, newest first
const cfRow = (status: string, url: string, commit: string) => `    <tr>
      <td><ul>${status}</ul><br/>
        <a href="https://dash.cloudflare.com/?to=/x/workers/services/view/shop/production/builds/b">View logs ↗</a></td>
      <td>${url ? `<a href="${url}">${url}</a>` : ""}</td>
      <td>${commit}</td>
      <td>2026-11-22T17:09:29.861Z</td>
      <td><a href="https://dash.cloudflare.com/?to=/x/workers/services/view/shop">Visit the dashboard ↗</a></td>
    </tr>`;
const SUCCESS = "<li><b>Build:</b> Success ✅</li><li><b>Deployment:</b> Success ✅</li>";
const cfByCommit = (...rows: string[]) => `## 🚀 Deploying Preview to Cloudflare 🚀
<!-- Preview URL -->
### Preview URL: https://feat-shop.acme.workers.dev (commit a47413f)
###### This URL reflects your latest Preview deployment

<!-- Preview Deployments -->
### Preview Deployments by commit

<table>
  <thead>
    <tr>
      <th align="left">Status</th>
      <th align="left">Deployment URL</th>
      <th align="left">Commit</th>
      <th align="left">Updated (UTC)</th>
      <th align="left">See this deployment's details</th>
    </tr>
  </thead>
  <tbody>
${rows.join("\n")}
  </tbody>
</table>`;

test("parseCloudflareComment: Workers 'Preview Deployments by commit' comment", () => {
  const body = cfByCommit(
    cfRow("<li><b>Build:</b> In progress 🔵</li>", "", "b2c3d4e"),
    cfRow("<li><b>Build:</b> Failed ❌</li>", "", "c3d4e5f"),
    cfRow(SUCCESS, "https://aebdb91c-shop.acme.workers.dev", "a47413f"),
  );
  // The URL on the commit's own row
  assert.equal(
    parseCloudflareComment(body, "a47413f9e8d7"),
    "https://aebdb91c-shop.acme.workers.dev",
  );
  // Commit building / failed: the old commit's URL isn't returned
  assert.equal(parseCloudflareComment(body, "b2c3d4e00000"), null);
  assert.equal(parseCloudflareComment(body, "c3d4e5f00000"), null);
  // Commit not in the table yet
  assert.equal(parseCloudflareComment(body, "ffffffffffff"), null);
  // Without a commit, the newest successful row
  assert.equal(parseCloudflareComment(body), "https://aebdb91c-shop.acme.workers.dev");
  // URLs outside workers.dev aren't accepted
  assert.equal(
    parseCloudflareComment(
      cfByCommit(cfRow(SUCCESS, "https://evil.example/x", "a47413f")),
      "a47413f",
    ),
    null,
  );
});

test("findPreviewForSha: several Cloudflare projects, the ready one is found while the last is building", async () => {
  const building = CF_WORKERS.replace(
    "✅ Deployment successful!",
    "⏳ Deployment in progress",
  ).replace("9f8e7d6a", "1a2b3c4d");
  const gh = fakeGh({
    "/issues/{issue_number}/comments": [
      { user: { login: "cloudflare-workers-and-pages[bot]" }, body: CF_PAGES },
      { user: { login: "cloudflare-workers-and-pages[bot]" }, body: building },
    ],
  });
  assert.equal(
    await findPreviewForSha(gh, "acme/shop", "1a2b3c4d5e6f", 3),
    "https://373f31e2.shop.pages.dev",
  );
});

test("findPreviewForSha: Cloudflare bot comment", async () => {
  const gh = fakeGh({
    "/issues/{issue_number}/comments": [
      { user: { login: "someone" }, body: "LGTM" },
      { user: { login: "cloudflare-workers-and-pages[bot]" }, body: CF_PAGES },
    ],
  });
  assert.equal(
    await findPreviewForSha(gh, "acme/shop", "1a2b3c4d5e6f", 3),
    "https://373f31e2.shop.pages.dev",
  );
});

test("findPreviewForSha: Render GitHub deployment (PR preview)", async () => {
  const gh = fakeGh({
    "/deployments/{deployment_id}/statuses": [
      { state: "success", environment_url: "https://shop-pr-3.onrender.com" },
    ],
    "/deployments": [{ id: 7, environment: "shop-pr-3", production_environment: false }],
  });
  assert.equal(
    await findPreviewForSha(gh, "acme/shop", "sha1", 3),
    "https://shop-pr-3.onrender.com",
  );
});
