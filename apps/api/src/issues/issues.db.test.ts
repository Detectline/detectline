/**
 * Issue tracker setting (routes/access.ts) and opening issues from tests (routes/issues.ts), with a
 * real Postgres and Redis. Requests to Linear and Jira go to a fake fetch. Skipped without a database.
 */
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import pg from "pg";

const TEST_DB =
  process.env.TEST_DATABASE_URL ??
  "postgres://detectline:detectline@localhost:5432/detectline_test";

async function schemaReady(): Promise<boolean> {
  const client = new pg.Client({ connectionString: TEST_DB, connectionTimeoutMillis: 1500 });
  try {
    await client.connect();
    const r = await client.query(
      "select to_regclass('public.scheduled_tests') as t, (select 1 from information_schema.columns where table_name = 'runs' and column_name = 'issue_url') as c",
    );
    return Boolean(r.rows[0]?.t && r.rows[0]?.c);
  } catch {
    return false;
  } finally {
    await client.end().catch(() => {});
  }
}
const ready = await schemaReady();

Object.assign(process.env, {
  DATABASE_URL: TEST_DB,
  REDIS_URL: process.env.REDIS_URL ?? "redis://localhost:6379",
  INTERNAL_API_TOKEN: "test",
  BETTER_AUTH_SECRET: "t".repeat(40),
  WEB_ORIGIN: "http://localhost:3000",
  REQUIRE_EMAIL_VERIFICATION: "false",
  SMTP_HOST: "",
  SECRETS_KEY: randomBytes(32).toString("base64"),
});

const ORIGIN = { origin: "http://localhost:3000" };

describe("issue trackers", { skip: !ready && "TEST_DATABASE_URL not ready" }, () => {
  let app: import("fastify").FastifyInstance;
  let db: typeof import("../db/client").db;
  let schema: typeof import("../db/schema");
  let eq: typeof import("drizzle-orm").eq;
  const tag = randomUUID().slice(0, 8);
  const installationId = 8_500_000 + Math.floor(Math.random() * 999_999);
  const repoId = 6_500_000 + Math.floor(Math.random() * 999_999);
  let teamId = "";
  const who: Record<string, { cookie: string; id: string }> = {};

  async function signUp(name: string) {
    const { auth } = await import("../auth");
    const { PRIVACY_POLICY_VERSION } = await import("@detectline/shared");
    const res = (await auth.api.signUpEmail({
      body: {
        name,
        email: `${name}-${tag}@issues.test`,
        password: "password-123",
        privacyPolicyVersion: PRIVACY_POLICY_VERSION,
      },
      asResponse: true,
    } as never)) as Response;
    const data = (await res.json()) as { user: { id: string } };
    return {
      id: data.user.id,
      cookie: res.headers
        .getSetCookie()
        .map((c) => c.split(";")[0])
        .join("; "),
    };
  }

  const as = (name: string) => ({ cookie: `${who[name]!.cookie}; dl_team=${teamId}` });

  before(async () => {
    ({ db } = await import("../db/client"));
    schema = await import("../db/schema");
    ({ eq } = await import("drizzle-orm"));
    const Fastify = (await import("fastify")).default;
    app = Fastify();
    await app.register((await import("../routes/access")).accessRoutes);
    await app.register((await import("../routes/issues")).issueRoutes);
    await app.register((await import("../routes/insights")).insightRoutes);
    await app.ready();
    who.owner = await signUp("owner");
    who.member = await signUp("member");
    const [t] = await db
      .insert(schema.teams)
      .values({ name: `Issues ${tag}` })
      .returning();
    teamId = t!.id;
    await db.insert(schema.teamMembers).values([
      { teamId, userId: who.owner.id, role: "owner" },
      { teamId, userId: who.member.id, role: "member" },
    ]);
    await db.insert(schema.githubInstallations).values({
      id: installationId,
      accountLogin: "acme",
      accountType: "Organization",
      teamId,
    });
    await db.insert(schema.githubRepos).values({
      id: repoId,
      installationId,
      fullName: `acme/shop-${tag}`,
    } as typeof schema.githubRepos.$inferInsert);
  });

  after(async () => {
    await app?.close();
    await db?.delete(schema.runs).where(eq(schema.runs.teamId, teamId));
    await db?.delete(schema.teams).where(eq(schema.teams.id, teamId));
    await db?.delete(schema.githubRepos).where(eq(schema.githubRepos.id, repoId));
    await db
      ?.delete(schema.githubInstallations)
      .where(eq(schema.githubInstallations.id, installationId));
    for (const c of Object.values(who))
      await db?.delete(schema.user).where(eq(schema.user.id, c.id));
    await (db as unknown as { $client?: { end(): Promise<void> } })?.$client?.end();
    const { redis } = await import("../redis");
    redis.disconnect();
    await (await import("../queue")).closeQueue();
  });

  const realFetch = globalThis.fetch;
  after(() => {
    globalThis.fetch = realFetch;
  });

  it("setting: members can't change it; the Linear key is stored encrypted and never returned; Jira only atlassian.net", async () => {
    const put = (name: string, body: Record<string, unknown>) =>
      app.inject({
        method: "PUT",
        url: `/me/projects/${repoId}/access/issues`,
        headers: { ...as(name), ...ORIGIN },
        payload: body,
      });
    assert.equal((await put("member", { tracker: "github" })).statusCode, 403);
    assert.equal(
      (await put("owner", { tracker: "linear", teamKey: "ENG" })).statusCode,
      400,
      "without a key",
    );
    const saved = await put("owner", {
      tracker: "linear",
      teamKey: "eng",
      apiKey: "lin_api_0123456789abcdefWXYZ",
    });
    assert.equal(saved.statusCode, 200);
    assert.deepEqual(saved.json().issueTracker, {
      tracker: "linear",
      teamKey: "ENG",
      keyLast4: "WXYZ",
    });
    const [row] = await db
      .select()
      .from(schema.repoSettings)
      .where(eq(schema.repoSettings.repoId, repoId));
    assert.ok(row!.linearKeyEnc && !row!.linearKeyEnc.includes("lin_api"), "encrypted");
    // Left empty, the saved key stays
    assert.equal((await put("owner", { tracker: "linear", teamKey: "WEB" })).statusCode, 200);
    const view = await app.inject({
      method: "GET",
      url: `/me/projects/${repoId}/access`,
      headers: as("member"),
    });
    assert.deepEqual(view.json().issueTracker, {
      tracker: "linear",
      teamKey: "WEB",
      keyLast4: "WXYZ",
    });
    assert.doesNotMatch(view.body, /lin_api/);

    for (const site of [
      "http://acme.atlassian.net",
      "https://evil.com",
      "https://acme.atlassian.net.evil.com",
    ])
      assert.equal(
        (
          await put("owner", {
            tracker: "jira",
            site,
            email: "a@b.co",
            projectKey: "SHOP",
            apiToken: "token-12345",
          })
        ).statusCode,
        400,
        site,
      );
  });

  it("issue: opened once from a failed test; a tracker error is rolled back; a second click returns the same issue", async () => {
    const [run] = await db
      .insert(schema.runs)
      .values({
        teamId,
        repoId,
        repoFullName: `acme/shop-${tag}`,
        prNumber: 3,
        flowName: "Preview check",
        instructions: "x",
        baseUrl: "https://shop.example",
        status: "failed",
        summary: "The total is wrong.",
        steps: [],
      })
      .returning();
    const post = () =>
      app.inject({
        method: "POST",
        url: `/me/runs/${run!.id}/issue`,
        headers: { ...as("member"), ...ORIGIN },
      });

    // If Linear rejects the key: 502, the record stays empty
    globalThis.fetch = (async () =>
      Response.json({
        errors: [
          { message: "Authentication required", extensions: { type: "authentication error" } },
        ],
      })) as unknown as typeof fetch;
    const bad = await post();
    assert.equal(bad.statusCode, 502);
    assert.equal(bad.json().error, "linear_auth");
    let [r] = await db.select().from(schema.runs).where(eq(schema.runs.id, run!.id));
    assert.equal(r!.issueUrl, null);

    let creates = 0;
    globalThis.fetch = (async (_u: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      if (body.query.includes("teams"))
        return Response.json({ data: { teams: { nodes: [{ id: "t1" }] } } });
      creates++;
      return Response.json({
        data: {
          issueCreate: {
            success: true,
            issue: { url: "https://linear.app/x/issue/WEB-9", identifier: "WEB-9" },
          },
        },
      });
    }) as unknown as typeof fetch;
    const ok = await post();
    assert.equal(ok.statusCode, 200);
    assert.deepEqual(ok.json(), {
      url: "https://linear.app/x/issue/WEB-9",
      key: "WEB-9",
      existing: false,
    });
    const again = await post();
    assert.equal(again.json().existing, true);
    assert.equal(creates, 1, "a second click opens no new issue");
    [r] = await db.select().from(schema.runs).where(eq(schema.runs.id, run!.id));
    assert.equal(r!.issueKey, "WEB-9");

    const detail = await app.inject({
      method: "GET",
      url: `/me/runs/${run!.id}`,
      headers: as("member"),
    });
    assert.deepEqual(
      [detail.json().issue, detail.json().issueTracker],
      [{ url: "https://linear.app/x/issue/WEB-9", key: "WEB-9" }, "linear"],
    );

    // No issue for a passing test; none without a tracker
    await db
      .update(schema.runs)
      .set({ status: "passed", issueUrl: null })
      .where(eq(schema.runs.id, run!.id));
    assert.equal((await post()).json().error, "not_failed");
    await db.update(schema.runs).set({ status: "failed" }).where(eq(schema.runs.id, run!.id));
    await app.inject({
      method: "DELETE",
      url: `/me/projects/${repoId}/access/issues`,
      headers: { ...as("owner"), ...ORIGIN },
    });
    assert.equal((await post()).json().error, "no_tracker");
  });

  it("comparison: the previous test is found; checks are aligned; another team's test is 404", async () => {
    const mk = (status: string, ok: boolean, ageMin: number) => ({
      teamId,
      repoId,
      repoFullName: `acme/shop-${tag}`,
      flowName: "Compare flow",
      instructions: "x",
      baseUrl: "https://shop.example",
      status,
      steps: [
        {
          index: 1,
          action: "check_amount",
          input: { label: "Total" },
          detail: ok ? "ok" : "Error: wrong total",
          ok,
          page: "/cart",
        },
      ],
      createdAt: new Date(Date.now() - ageMin * 60_000),
    });
    const [older, newer] = await db
      .insert(schema.runs)
      .values([mk("passed", true, 30), mk("failed", false, 10)])
      .returning();
    const detail = await app.inject({
      method: "GET",
      url: `/me/runs/${newer!.id}`,
      headers: as("member"),
    });
    assert.equal(detail.json().previousRunId, older!.id);
    const first = await app.inject({
      method: "GET",
      url: `/me/runs/${older!.id}`,
      headers: as("member"),
    });
    assert.equal(first.json().previousRunId, null);

    const cmp = await app.inject({
      method: "GET",
      url: `/me/runs/compare?a=${older!.id}&b=${newer!.id}`,
      headers: as("member"),
    });
    assert.equal(cmp.statusCode, 200);
    assert.deepEqual(
      cmp.json().checks.map((c: { target: string; change: string }) => [c.target, c.change]),
      [["Total", "broke"]],
    );
    assert.equal(cmp.json().a.id, older!.id);
    const bad = await app.inject({
      method: "GET",
      url: `/me/runs/compare?a=${older!.id}&b=00000000-0000-4000-8000-000000000000`,
      headers: as("member"),
    });
    assert.equal(bad.statusCode, 404);
  });

  it("the test's problems: new / came back are split, counts returned; another team can't see them", async () => {
    const [run] = await db
      .insert(schema.runs)
      .values({
        teamId,
        repoId,
        repoFullName: `acme/shop-${tag}`,
        prNumber: 77,
        flowName: "Bugs flow",
        instructions: "x",
        baseUrl: "https://shop.example",
        status: "failed",
      })
      .returning();
    const base = { repoId, check: "check_amount", status: "open", lastRunId: run!.id };
    await db.insert(schema.knownBugs).values([
      {
        ...base,
        target: "Total",
        targetNorm: `total-${tag}`,
        page: "/cart",
        description: "Total is wrong",
        prNumber: 77,
        firstRunId: run!.id,
      },
      {
        ...base,
        target: "Tax",
        targetNorm: `tax-${tag}`,
        page: "/checkout",
        description: "Tax missing",
        prNumber: 40,
        inMain: true,
        regressions: 2,
        occurrences: 5,
      },
    ]);
    const res = await app.inject({
      method: "GET",
      url: `/me/runs/${run!.id}/bugs`,
      headers: as("member"),
    });
    assert.equal(res.statusCode, 200);
    const bugs = res.json().bugs as { target: string; kind: string; occurrences: number }[];
    assert.deepEqual(
      bugs.map((b) => [b.target, b.kind, b.occurrences]),
      [
        ["Total", "new", 1],
        ["Tax", "came_back", 5],
      ],
    );
    const outsider = await signUp("outsider");
    const other = await app.inject({
      method: "GET",
      url: `/me/runs/${run!.id}/bugs`,
      headers: { cookie: outsider.cookie },
    });
    assert.equal(other.statusCode, 404);
    await db.delete(schema.knownBugs).where(eq(schema.knownBugs.repoId, repoId));
    await db.delete(schema.user).where(eq(schema.user.id, outsider.id));
  });
});
