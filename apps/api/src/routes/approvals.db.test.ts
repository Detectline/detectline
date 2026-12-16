/**
 * Approving tests in Detectline (routes/approvals.ts): only team members see it; it can't be approved
 * without a linked GitHub account; a decided request can't be approved again. The approval itself is
 * the GitHub flow (decisions.ts), tested there. Skipped without a database.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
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
      "select 1 from information_schema.columns where table_name = 'repo_settings' and column_name = 'slack_approvals'",
    );
    return r.rowCount === 1;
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
});

const ORIGIN = { origin: "http://localhost:3000" };

describe("approval in Detectline", { skip: !ready && "TEST_DATABASE_URL not ready" }, () => {
  let app: import("fastify").FastifyInstance;
  let db: typeof import("../db/client").db;
  let schema: typeof import("../db/schema");
  let eq: typeof import("drizzle-orm").eq;
  const tag = randomUUID().slice(0, 8);
  const installationId = 7_000_000 + Math.floor(Math.random() * 999_999);
  let teamId = "";
  let approvalId = "";
  const cookies: Record<string, { cookie: string; id: string }> = {};

  async function signUp(name: string) {
    const { auth } = await import("../auth");
    const { PRIVACY_POLICY_VERSION } = await import("@detectline/shared");
    const res = (await auth.api.signUpEmail({
      body: {
        name,
        email: `${name}-${tag}@approve.test`,
        password: "password-123",
        privacyPolicyVersion: PRIVACY_POLICY_VERSION,
      },
      asResponse: true,
    } as never)) as Response;
    assert.equal(res.status, 200);
    const data = (await res.json()) as { user: { id: string } };
    return {
      id: data.user.id,
      cookie: res.headers
        .getSetCookie()
        .map((c) => c.split(";")[0])
        .join("; "),
    };
  }

  before(async () => {
    ({ db } = await import("../db/client"));
    schema = await import("../db/schema");
    ({ eq } = await import("drizzle-orm"));
    const Fastify = (await import("fastify")).default;
    app = Fastify();
    await app.register((await import("./approvals")).approvalRoutes);
    await app.ready();
    cookies.member = await signUp("member");
    cookies.outsider = await signUp("outsider");
    const [t] = await db
      .insert(schema.teams)
      .values({ name: `Approve ${tag}` })
      .returning();
    teamId = t!.id;
    await db
      .insert(schema.teamMembers)
      .values({ teamId, userId: cookies.member.id, role: "member" });
    await db.insert(schema.githubInstallations).values({
      id: installationId,
      accountLogin: "acme",
      accountType: "Organization",
      teamId,
    });
    const [a] = await db
      .insert(schema.approvals)
      .values({
        installationId,
        repoId: 4242,
        repoFullName: "acme/shop",
        prNumber: 12,
        headSha: "abc123",
        previewUrl: "https://pr-12.acme.dev",
        flowName: "pr",
        instructions: "test",
        estimateUsd: 0.4,
        trigger: "auto",
        devices: ["desktop", "galaxy_s24"],
      })
      .returning();
    approvalId = a!.id;
  });

  after(async () => {
    await app?.close();
    await db?.delete(schema.approvals).where(eq(schema.approvals.id, approvalId));
    await db
      ?.delete(schema.githubInstallations)
      .where(eq(schema.githubInstallations.id, installationId));
    await db?.delete(schema.teams).where(eq(schema.teams.id, teamId));
    for (const c of Object.values(cookies))
      await db?.delete(schema.user).where(eq(schema.user.id, c.id));
    await (db as unknown as { $client?: { end(): Promise<void> } })?.$client?.end();
    const { redis } = await import("../redis");
    redis.disconnect();
    await (await import("../queue")).closeQueue();
  });

  it("a member sees the summary (total estimate for two devices); a non-member doesn't", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/me/approvals/${approvalId}`,
      headers: { cookie: cookies.member!.cookie },
    });
    assert.equal(res.statusCode, 200);
    const body = res.json() as {
      repo: string;
      estimateUsd: number;
      status: string;
      github: unknown;
    };
    assert.equal(body.repo, "acme/shop");
    assert.equal(body.status, "pending");
    assert.equal(body.github, null);
    assert.ok(body.estimateUsd > 0.4, "the phone run is added to the estimate");
    const other = await app.inject({
      method: "GET",
      url: `/me/approvals/${approvalId}`,
      headers: { cookie: cookies.outsider!.cookie },
    });
    assert.equal(other.statusCode, 404);
    const bad = await app.inject({
      method: "GET",
      url: "/me/approvals/not-a-uuid",
      headers: { cookie: cookies.member!.cookie },
    });
    assert.equal(bad.statusCode, 404);
  });

  it("pending list: the team's waiting approvals; other teams' and decided ones don't show", async () => {
    const list = (cookie: string) =>
      app.inject({ method: "GET", url: "/me/approvals", headers: { cookie } });
    const res = await list(`${cookies.member!.cookie}; dl_team=${teamId}`);
    assert.equal(res.statusCode, 200);
    const body = res.json() as { approvals: { id: string; repo: string }[]; github: unknown };
    assert.deepEqual(
      body.approvals.map((a) => [a.id, a.repo]),
      [[approvalId, "acme/shop"]],
    );
    assert.equal(body.github, null);
    // A non-member's selected team is their own account: this approval doesn't show there
    const other = await list(cookies.outsider!.cookie);
    assert.equal(other.statusCode, 200);
    assert.deepEqual((other.json() as { approvals: unknown[] }).approvals, []);
  });

  it("approval: not from another site, not without a linked GitHub account, not once decided", async () => {
    const approve = (headers: Record<string, string>) =>
      app.inject({ method: "POST", url: `/me/approvals/${approvalId}/approve`, headers });
    assert.equal((await approve({ cookie: cookies.member!.cookie })).statusCode, 403);
    assert.equal((await approve({ cookie: cookies.outsider!.cookie, ...ORIGIN })).statusCode, 404);
    const noGithub = await approve({ cookie: cookies.member!.cookie, ...ORIGIN });
    assert.equal(noGithub.statusCode, 409);
    assert.equal((noGithub.json() as { error: string }).error, "github_not_linked");
    await db
      .update(schema.approvals)
      .set({ status: "skipped", decidedBy: "octocat" })
      .where(eq(schema.approvals.id, approvalId));
    const decided = await approve({ cookie: cookies.member!.cookie, ...ORIGIN });
    assert.equal(decided.statusCode, 409);
    assert.equal((decided.json() as { error: string }).error, "not_pending");
  });

  it("if the team requires two-step verification, that comes first", async () => {
    await db
      .update(schema.teams)
      .set({ requireTwoFactor: true })
      .where(eq(schema.teams.id, teamId));
    const res = await app.inject({
      method: "POST",
      url: `/me/approvals/${approvalId}/approve`,
      headers: { cookie: cookies.member!.cookie, ...ORIGIN },
    });
    assert.equal(res.statusCode, 403);
    assert.equal((res.json() as { error: string }).error, "two_factor_required");
  });
});
