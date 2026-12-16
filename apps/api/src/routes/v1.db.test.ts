/**
 * API keys (routes/api-keys.ts) and the public API (routes/v1.ts), with a real Postgres and Redis:
 * only the owner creates keys, a key is shown once and stops working when revoked; starting a test
 * checks the project, address, Anthropic key and monthly limit. Skipped without a database.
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
    const r = await client.query("select to_regclass('public.api_keys') as t");
    return Boolean(r.rows[0]?.t);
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

describe("API keys and v1", { skip: !ready && "TEST_DATABASE_URL not ready" }, () => {
  let app: import("fastify").FastifyInstance;
  let db: typeof import("../db/client").db;
  let schema: typeof import("../db/schema");
  let eq: typeof import("drizzle-orm").eq;
  const tag = randomUUID().slice(0, 8);
  const installationId = 8_700_000 + Math.floor(Math.random() * 999_999);
  const repoId = 6_700_000 + Math.floor(Math.random() * 999_999);
  let teamId = "";
  const who: Record<string, { cookie: string; id: string }> = {};

  async function signUp(name: string) {
    const { auth } = await import("../auth");
    const { PRIVACY_POLICY_VERSION } = await import("@detectline/shared");
    const res = (await auth.api.signUpEmail({
      body: {
        name,
        email: `${name}-${tag}@v1.test`,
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
    await app.register((await import("@fastify/rate-limit")).default, { global: false });
    await app.register((await import("./api-keys")).apiKeyRoutes);
    await app.register((await import("./v1")).v1Routes);
    await app.register((await import("./saved-flows")).savedFlowRoutes);
    await app.ready();
    who.owner = await signUp("owner");
    who.member = await signUp("member");
    const [t] = await db
      .insert(schema.teams)
      .values({ name: `V1 ${tag}` })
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
    await db?.delete(schema.teams).where(eq(schema.teams.name, `Other ${tag}`));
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

  const bearer = (key: string) => ({ authorization: `Bearer ${key}` });
  let key = "";

  it("key: only the owner creates it; shown once; only the prefix in the list", async () => {
    const create = (name: string) =>
      app.inject({
        method: "POST",
        url: "/me/team/api-keys",
        headers: { ...as(name), ...ORIGIN },
        payload: { name: "GitHub Actions", password: "password-123" },
      });
    assert.equal((await create("member")).statusCode, 403);
    // Creating a key requires re-authentication (teams/step-up.ts): not without or with a wrong password
    const noPw = await app.inject({
      method: "POST",
      url: "/me/team/api-keys",
      headers: { ...as("owner"), ...ORIGIN },
      payload: { name: "GitHub Actions" },
    });
    assert.deepEqual([noPw.statusCode, noPw.json().error], [400, "password_required"]);
    const badPw = await app.inject({
      method: "POST",
      url: "/me/team/api-keys",
      headers: { ...as("owner"), ...ORIGIN },
      payload: { name: "GitHub Actions", password: "nope-nope-1" },
    });
    assert.deepEqual([badPw.statusCode, badPw.json().error], [400, "wrong_password"]);
    const res = await create("owner");
    assert.equal(res.statusCode, 201);
    key = res.json().key;
    assert.match(key, /^dl_[A-Za-z0-9_-]{43}$/);
    const list = await app.inject({
      method: "GET",
      url: "/me/team/api-keys",
      headers: as("member"),
    });
    assert.deepEqual(
      list.json().keys.map((k: { name: string; prefix: string }) => [k.name, k.prefix]),
      [["GitHub Actions", key.slice(0, 11)]],
    );
    assert.ok(!list.body.includes(key));
    const [row] = await db.select().from(schema.apiKeys).where(eq(schema.apiKeys.teamId, teamId));
    assert.notEqual(row!.hash, key, "the key itself isn't stored");
  });

  it("v1: 401 without a key; projects are the team's", async () => {
    assert.equal((await app.inject({ method: "GET", url: "/v1/projects" })).statusCode, 401);
    assert.equal(
      (
        await app.inject({
          method: "GET",
          url: "/v1/projects",
          headers: bearer("dl_" + "x".repeat(43)),
        })
      ).statusCode,
      401,
    );
    const res = await app.inject({ method: "GET", url: "/v1/projects", headers: bearer(key) });
    assert.deepEqual(res.json().projects, [{ id: repoId, name: `acme/shop-${tag}` }]);
  });

  it("v1 test: project and address are checked; Anthropic key and monthly limit; queued once started", async () => {
    const start = (payload: Record<string, unknown>) =>
      app.inject({ method: "POST", url: "/v1/runs", headers: bearer(key), payload });
    assert.equal(
      (await start({ project: "acme/other", url: "https://example.com" })).statusCode,
      404,
    );
    assert.equal(
      (await start({ project: `acme/shop-${tag}`, url: "http://example.com" })).statusCode,
      400,
    );
    assert.equal(
      (await start({ project: `acme/shop-${tag}`, url: "https://127.0.0.1/" })).json().error,
      "url_not_allowed",
    );
    const poor = await start({ project: `acme/shop-${tag}`, url: "https://example.com/" });
    assert.equal(poor.statusCode, 409);
    assert.equal(poor.json().error, "no_model_key");

    await db
      .update(schema.teams)
      .set({ anthropicKeyEnc: "test" })
      .where(eq(schema.teams.id, teamId));
    await db.update(schema.teams).set({ monthlyLimitUsd: 0.01 }).where(eq(schema.teams.id, teamId));
    assert.equal(
      (await start({ project: `acme/shop-${tag}`, url: "https://example.com/" })).json().error,
      "monthly_limit",
    );
    await db.update(schema.teams).set({ monthlyLimitUsd: null }).where(eq(schema.teams.id, teamId));

    const ok = await start({
      project: `acme/shop-${tag}`,
      url: "https://example.com/",
      instructions: "Add a product to the cart and check the total.",
      device: "iphone_17_pro",
    });
    assert.equal(ok.statusCode, 201);
    const body = ok.json();
    assert.equal(body.status, "queued");
    assert.equal(body.done, false);
    assert.ok(body.estimateUsd > 0);
    const [run] = await db.select().from(schema.runs).where(eq(schema.runs.id, body.id));
    assert.equal(run!.trigger, "api");
    assert.equal(run!.triggeredBy, "api: GitHub Actions");
    assert.equal(run!.device, "iphone_17_pro");
    assert.equal(run!.repoId, repoId);
    assert.ok((run!.reservedUsd ?? 0) > 0);

    // Result: problems once finished
    await db
      .update(schema.runs)
      .set({
        status: "failed",
        summary: "Total is wrong.",
        steps: [
          {
            index: 1,
            action: "check_amount",
            input: { label: "Total" },
            detail: "Error: expected 90.00, page shows 100.00",
            ok: false,
          },
        ],
      })
      .where(eq(schema.runs.id, body.id));
    const got = await app.inject({
      method: "GET",
      url: `/v1/runs/${body.id}`,
      headers: bearer(key),
    });
    assert.equal(got.json().done, true);
    assert.equal(got.json().problems.length, 1);
    assert.match(got.json().reproUrl, /\/api\/runs\/.+\/repro\.spec\.ts$/);

    // Another team's key can't see this test
    const [other] = await db
      .insert(schema.teams)
      .values({ name: `Other ${tag}` })
      .returning();
    const { generateKey } = await import("../api-keys");
    const g = generateKey();
    await db
      .insert(schema.apiKeys)
      .values({ teamId: other!.id, name: "x", prefix: g.prefix, hash: g.hash });
    assert.equal(
      (await app.inject({ method: "GET", url: `/v1/runs/${body.id}`, headers: bearer(g.key) }))
        .statusCode,
      404,
    );
  });

  it("saved flow: the owner adds it; v1 runs it by name; 404 if missing", async () => {
    const add = (name: string, payload: Record<string, unknown>) =>
      app.inject({
        method: "POST",
        url: `/me/projects/${repoId}/flows`,
        headers: { ...as(name), ...ORIGIN },
        payload,
      });
    const flow = { name: "Checkout", instructions: "Add the shirt to the cart and pay." };
    assert.equal((await add("member", flow)).statusCode, 403);
    assert.equal((await add("owner", flow)).statusCode, 201);
    assert.equal((await add("owner", { ...flow, name: "checkout" })).statusCode, 409, "same name");
    assert.equal((await add("owner", { ...flow, name: "-x" })).statusCode, 400);

    const list = await app.inject({
      method: "GET",
      url: `/v1/flows?project=acme/shop-${tag}`,
      headers: bearer(key),
    });
    assert.deepEqual(list.json().flows, [flow]);

    const start = (payload: Record<string, unknown>) =>
      app.inject({
        method: "POST",
        url: "/v1/runs",
        headers: bearer(key),
        payload: { project: `acme/shop-${tag}`, url: "https://example.com/", ...payload },
      });
    const missing = await start({ flow: "Refund" });
    assert.equal(missing.statusCode, 404);
    assert.equal(missing.json().error, "flow_not_found");
    const ok = await start({ flow: "CHECKOUT", instructions: "Also try the code SPRING10." });
    assert.equal(ok.statusCode, 201, ok.body);
    const [run] = await db.select().from(schema.runs).where(eq(schema.runs.id, ok.json().id));
    assert.equal(run!.flowName, "Checkout");
    assert.equal(
      run!.instructions,
      "Add the shirt to the cart and pay.\n\nAlso: Also try the code SPRING10.",
    );
  });

  it("restricted keys: read-only, single project, monthly limit, expiry", async () => {
    const make = (payload: Record<string, unknown>) =>
      app.inject({
        method: "POST",
        url: "/me/team/api-keys",
        headers: { ...as("owner"), ...ORIGIN },
        payload: { name: "limited", password: "password-123", ...payload },
      });
    assert.equal((await make({ repoId: 1 })).statusCode, 400, "a project not in the team");
    assert.equal((await make({ expiresInDays: 7 })).statusCode, 400, "only 30, 90, 365");

    const reader = (await make({ scope: "read" })).json().key as string;
    const read = await app.inject({
      method: "POST",
      url: "/v1/runs",
      headers: bearer(reader),
      payload: { project: `acme/shop-${tag}`, url: "https://example.com/" },
    });
    assert.equal(read.statusCode, 403);
    assert.equal(read.json().error, "read_only_key");
    assert.equal(
      (await app.inject({ method: "GET", url: "/v1/projects", headers: bearer(reader) }))
        .statusCode,
      200,
    );

    // Another project: a key tied to one project doesn't see it
    const otherRepo = repoId + 1;
    await db.insert(schema.githubRepos).values({
      id: otherRepo,
      installationId,
      fullName: `acme/blog-${tag}`,
    } as typeof schema.githubRepos.$inferInsert);
    try {
      const single = (await make({ repoId })).json().key as string;
      const projects = await app.inject({
        method: "GET",
        url: "/v1/projects",
        headers: bearer(single),
      });
      assert.deepEqual(
        projects.json().projects.map((p: { name: string }) => p.name),
        [`acme/shop-${tag}`],
      );
      const blocked = await app.inject({
        method: "POST",
        url: "/v1/runs",
        headers: bearer(single),
        payload: { project: `acme/blog-${tag}`, url: "https://example.com/" },
      });
      assert.equal(blocked.statusCode, 404);

      // Monthly limit: the total of tests started with the key
      const capped = await make({ monthlyLimitUsd: 0.01 });
      assert.equal(capped.statusCode, 201);
      const over = await app.inject({
        method: "POST",
        url: "/v1/runs",
        headers: bearer(capped.json().key),
        payload: { project: `acme/shop-${tag}`, url: "https://example.com/" },
      });
      assert.equal(over.statusCode, 402);
      assert.equal(over.json().error, "key_limit");

      // An expired key doesn't work
      const soon = await make({ expiresInDays: 30 });
      const k = soon.json().key as string;
      assert.equal(
        (await app.inject({ method: "GET", url: "/v1/projects", headers: bearer(k) })).statusCode,
        200,
      );
      await db
        .update(schema.apiKeys)
        .set({ expiresAt: new Date(Date.now() - 1000) })
        .where(eq(schema.apiKeys.id, soon.json().id));
      assert.equal(
        (await app.inject({ method: "GET", url: "/v1/projects", headers: bearer(k) })).statusCode,
        401,
      );
      const list = await app.inject({
        method: "GET",
        url: "/me/team/api-keys",
        headers: as("owner"),
      });
      const row = list.json().keys.find((x: { id: string }) => x.id === soon.json().id);
      assert.equal(row.expired, true);
    } finally {
      await db.delete(schema.githubRepos).where(eq(schema.githubRepos.id, otherRepo));
    }
  });

  it("a revoked key stops working right away", async () => {
    const list = await app.inject({
      method: "GET",
      url: "/me/team/api-keys",
      headers: as("owner"),
    });
    const id = list.json().keys[0].id;
    assert.equal(
      (
        await app.inject({
          method: "DELETE",
          url: `/me/team/api-keys/${id}`,
          headers: { ...as("member"), ...ORIGIN },
        })
      ).statusCode,
      403,
    );
    const del = await app.inject({
      method: "DELETE",
      url: `/me/team/api-keys/${id}`,
      headers: { ...as("owner"), ...ORIGIN },
    });
    assert.equal(del.statusCode, 200);
    assert.equal(
      (await app.inject({ method: "GET", url: "/v1/projects", headers: bearer(key) })).statusCode,
      401,
    );
  });
});
