/**
 * Teams end to end: a real Postgres (TEST_DATABASE_URL, schema set up with db:push) and real
 * Better Auth sessions. Skipped when the database is missing or the schema isn't set up.
 *
 *   DATABASE_URL=postgres://detectline:detectline@localhost:5432/detectline_test pnpm --filter @detectline/api db:push
 *   pnpm --filter @detectline/api test
 *
 * Empties the test database at the start: don't point it at your development database.
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import pg from "pg";

const TEST_DB =
  process.env.TEST_DATABASE_URL ??
  "postgres://detectline:detectline@localhost:5432/detectline_test";

async function schemaReady(): Promise<boolean> {
  const client = new pg.Client({ connectionString: TEST_DB, connectionTimeoutMillis: 1500 });
  try {
    await client.connect();
    const r = await client.query("select to_regclass('public.team_invitations') as t");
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

describe("teams (with a database)", { skip: !ready && "TEST_DATABASE_URL not ready" }, () => {
  // Modules read env when loaded: import them only if the test will run
  let app: import("fastify").FastifyInstance;
  let mod: {
    db: typeof import("../db/client").db;
    schema: typeof import("../db/schema");
    auth: typeof import("../auth").auth;
    migrate: typeof import("./migrate");
    sql: typeof import("drizzle-orm").sql;
  };
  type Who = { cookie: string; id: string; email: string; teamId: string };
  const people: Record<string, Who> = {};
  // Users' personal accounts (the owner's; the others' teamId already is their personal account)
  const personalOf: Record<string, string> = {};
  let runId: string;
  const repoId = 9001;

  async function signUp(name: string): Promise<Who> {
    const email = `${name}@team.test`;
    const { PRIVACY_POLICY_VERSION } = await import("@detectline/shared");
    const res = (await mod.auth.api.signUpEmail({
      body: { name, email, password: "password-123", privacyPolicyVersion: PRIVACY_POLICY_VERSION },
      asResponse: true,
    } as never)) as Response;
    assert.equal(res.status, 200, `sign-up: ${name}`);
    const data = (await res.json()) as { user: { id: string } };
    const cookie = res.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");
    const me = await app.inject({ method: "GET", url: "/me/teams", headers: { cookie } });
    const body = me.json() as { active: { id: string } };
    return { cookie, id: data.user.id, email, teamId: body.active.id };
  }

  /** Signs up and creates a team with members (teamId is that team, not the personal account). */
  async function signUpWithTeam(name: string): Promise<Who> {
    const who = await signUp(name);
    const res = await app.inject({
      method: "POST",
      url: "/me/teams",
      headers: { cookie: who.cookie, ...ORIGIN },
      payload: { name: `${name} team` },
    });
    assert.equal(res.statusCode, 201);
    return { ...who, teamId: (res.json() as { id: string }).id };
  }

  /** A request with a specific team selected. */
  const as = (who: Who, teamId?: string) => ({
    cookie: `${who.cookie}${teamId ? `; dl_team=${teamId}` : ""}`,
  });

  before(async () => {
    const { db } = await import("../db/client");
    const schema = await import("../db/schema");
    const { auth } = await import("../auth");
    const migrate = await import("./migrate");
    const { sql } = await import("drizzle-orm");
    mod = { db, schema, auth, migrate, sql };
    await db.execute(
      sql`truncate table "user", teams, github_installations, runs, approvals cascade`,
    );

    const Fastify = (await import("fastify")).default;
    const { ZodError } = await import("zod");
    app = Fastify();
    app.setErrorHandler((err, _req, reply) => {
      if (err instanceof ZodError) return reply.code(400).send({ error: "validation" });
      return reply.code((err as { statusCode?: number }).statusCode ?? 500).send({ error: "x" });
    });
    await app.register((await import("../routes/teams")).teamRoutes);
    await app.register((await import("../routes/runs")).runRoutes);
    await app.register((await import("../routes/account")).accountRoutes);
    await app.register((await import("../routes/access")).accessRoutes);
    await app.register((await import("../routes/badge")).badgeRoutes);
    await app.register((await import("../routes/projects")).projectRoutes);
    await app.register((await import("../routes/github-account")).githubAccountRoutes);
    await app.ready();

    for (const name of ["owner", "mod", "member", "outsider"]) people[name] = await signUp(name);
    // At sign-up everyone gets only a personal account; the owner creates a team (tests run in it)
    const owner = people.owner!;
    personalOf.owner = owner.teamId;
    const created = await app.inject({
      method: "POST",
      url: "/me/teams",
      headers: { ...as(owner), ...ORIGIN },
      payload: { name: "Acme" },
    });
    assert.equal(created.statusCode, 201);
    owner.teamId = (created.json() as { id: string }).id;
  });

  after(async () => {
    await app?.close();
    await (mod?.db as unknown as { $client?: { end(): Promise<void> } })?.$client?.end();
    // Don't let the ioredis connection (github-account routes) keep the test running
    const { redis } = await import("../redis");
    redis.disconnect();
    await (await import("../queue")).closeQueue();
  });

  it("sign-up creates no team: everyone gets only a personal account; teams are created separately", async () => {
    for (const [name, who] of Object.entries(people)) {
      const res = await app.inject({ method: "GET", url: "/me/teams", headers: as(who) });
      const body = res.json() as {
        teams: { id: string; role: string; personal: boolean; name: string }[];
        permissions: { invite: boolean; deleteTeam: boolean; manageSpending: boolean };
      };
      const personal = body.teams.filter((t) => t.personal);
      assert.equal(personal.length, 1, name);
      assert.equal(personal[0]!.role, "owner");
      assert.equal(personal[0]!.name, name);
      // The personal account comes first; the team the owner created is listed too
      assert.equal(body.teams[0]!.personal, true);
      assert.equal(body.teams.length, name === "owner" ? 2 : 1, name);
    }
    // Team-only actions are off on a personal account; spending and API keys are on
    const mine = await app.inject({
      method: "GET",
      url: "/me/teams",
      headers: as(people.member!, people.member!.teamId),
    });
    const perms = (mine.json() as { permissions: Record<string, boolean> }).permissions;
    assert.deepEqual(
      [perms.invite, perms.deleteTeam, perms.renameTeam, perms.changeRoles, perms.manageSpending],
      [false, false, false, false, true],
    );
  });

  it("a personal account has no invitations, deletion, renaming or 2FA requirement", async () => {
    const { owner, member } = people as Record<string, Who>;
    const send = (method: "POST" | "PATCH" | "DELETE", url: string, payload?: object) =>
      app.inject({
        method,
        url,
        headers: { ...as(owner!, personalOf.owner), ...ORIGIN },
        ...(payload ? { payload } : {}),
      });
    for (const [method, url, payload] of [
      ["POST", "/me/team/invitations", { email: member!.email, role: "member" }],
      ["DELETE", "/me/team", { password: "password-123" }],
      ["PATCH", "/me/team", { name: "Renamed" }],
      ["PATCH", "/me/team/security", { requireTwoFactor: true }],
    ] as const) {
      const res = await send(method, url, payload);
      assert.deepEqual(
        [res.statusCode, (res.json() as { error: string }).error],
        [403, "personal_account"],
        `${method} ${url}`,
      );
    }
    // Account settings like the approval policy can still change on a personal account
    const policy = await send("PATCH", "/me/team/approval-policy", { policy: "members" });
    assert.equal(policy.statusCode, 200);
  });

  it("invitation: single-use, tied to the email; a moderator invites members only", async () => {
    const { owner, mod: moderator, member, outsider } = people as Record<string, Who>;
    const invite = async (from: Who, email: string, role: string, headers = ORIGIN) =>
      app.inject({
        method: "POST",
        url: "/me/team/invitations",
        headers: { ...as(from, owner!.teamId), ...headers },
        payload: { email, role },
      });
    const tokenOf = (url: string) => url.split("/invite/")[1]!;

    // Changes from another site (no Origin) are rejected
    assert.equal(
      (await invite(owner!, moderator!.email, "moderator", {} as never)).statusCode,
      403,
    );

    const r1 = await invite(owner!, moderator!.email, "moderator");
    assert.equal(r1.statusCode, 201);
    const t1 = tokenOf((r1.json() as { url: string }).url);

    // Someone else can't join with this link
    const wrong = await app.inject({
      method: "POST",
      url: `/invitations/${t1}/accept`,
      headers: { ...as(outsider!), ...ORIGIN },
    });
    assert.deepEqual([wrong.statusCode, wrong.json()], [409, { error: "wrong_email" }]);

    const preview = await app.inject({
      method: "GET",
      url: `/invitations/${t1}`,
      headers: as(moderator!),
    });
    assert.equal((preview.json() as { state: string }).state, "ok");

    const ok = await app.inject({
      method: "POST",
      url: `/invitations/${t1}/accept`,
      headers: { ...as(moderator!), ...ORIGIN },
    });
    assert.equal(ok.statusCode, 200);
    assert.match(String(ok.headers["set-cookie"]), new RegExp(`dl_team=${owner!.teamId}`));

    // The same link doesn't work twice
    const again = await app.inject({
      method: "POST",
      url: `/invitations/${t1}/accept`,
      headers: { ...as(moderator!), ...ORIGIN },
    });
    assert.deepEqual([again.statusCode, again.json()], [409, { error: "accepted" }]);

    // A moderator invites a member, can't invite a moderator
    assert.equal((await invite(moderator!, member!.email, "moderator")).statusCode, 403);
    const r2 = await invite(moderator!, member!.email, "member");
    assert.equal(r2.statusCode, 201);
    // A new invitation cancels the previous one
    const r3 = await invite(moderator!, member!.email, "member");
    const stale = await app.inject({
      method: "POST",
      url: `/invitations/${tokenOf((r2.json() as { url: string }).url)}/accept`,
      headers: { ...as(member!), ...ORIGIN },
    });
    assert.deepEqual([stale.statusCode, stale.json()], [409, { error: "revoked" }]);
    const fresh = await app.inject({
      method: "POST",
      url: `/invitations/${tokenOf((r3.json() as { url: string }).url)}/accept`,
      headers: { ...as(member!), ...ORIGIN },
    });
    assert.equal(fresh.statusCode, 200);

    // A member can't invite; an existing member can't be invited
    assert.equal((await invite(member!, "x@team.test", "member")).statusCode, 403);
    assert.equal((await invite(owner!, member!.email, "member")).statusCode, 409);
  });

  it("runs, repro links and key status are visible to all team members; not in another team", async () => {
    const { db, schema } = mod;
    const { owner, member, outsider } = people as Record<string, Who>;
    await db.insert(schema.githubInstallations).values({
      id: 777,
      accountLogin: "acme",
      accountType: "Organization",
      teamId: owner!.teamId,
      userId: owner!.id,
    });
    await db
      .insert(schema.githubRepos)
      .values({ id: repoId, installationId: 777, fullName: "acme/shop" });
    const [run] = await db
      .insert(schema.runs)
      .values({
        teamId: owner!.teamId,
        userId: owner!.id,
        flowName: "cart",
        instructions: "Check the cart.",
        baseUrl: "https://shop.test",
        status: "failed",
        steps: [
          { index: 0, action: "goto", input: { url: "/cart" }, detail: "ok", ok: true },
          {
            index: 1,
            action: "assert_text",
            input: { text: "Total" },
            detail: "missing",
            ok: false,
          },
        ],
        repoId,
        repoFullName: "acme/shop",
      })
      .returning({ id: schema.runs.id });
    runId = run!.id;
    await db
      .update(schema.teams)
      .set({ anthropicKeyEnc: "test" })
      .where(mod.sql`id = ${owner!.teamId}`);

    for (const path of [`/runs/${runId}`, `/runs/${runId}/repro.spec.ts`]) {
      const res = await app.inject({
        method: "GET",
        url: path,
        headers: as(member!, owner!.teamId),
      });
      assert.equal(res.statusCode, 200, `member: ${path}`);
      // An outsider can't see it even by writing this team into their cookie (falls back to their own team)
      const out = await app.inject({
        method: "GET",
        url: path,
        headers: as(outsider!, owner!.teamId),
      });
      assert.equal(out.statusCode, 404, `outsider: ${path}`);
    }
    const usage = async (who: Who, team?: string) =>
      (
        (await app.inject({ method: "GET", url: "/me/usage", headers: as(who, team) })).json() as {
          modelKey: boolean;
        }
      ).modelKey;
    assert.equal(await usage(member!, owner!.teamId), true);
    assert.equal(await usage(outsider!, owner!.teamId), false);
    // Team switcher: back on their own team the member sees that team's (missing) key
    assert.equal(await usage(member!, member!.teamId), false);

    const projects = await app.inject({
      method: "GET",
      url: "/me/projects",
      headers: as(member!, owner!.teamId),
    });
    assert.deepEqual(
      (projects.json() as { repos: { fullName: string }[] }).repos.map((r) => r.fullName),
      ["acme/shop"],
    );
  });

  it("project settings belong to owners and moderators; members can't change them but can view and mark problems", async () => {
    const { owner, mod: moderator, member } = people as Record<string, Who>;
    const put = (who: Who) =>
      app.inject({
        method: "PUT",
        url: `/me/projects/${repoId}/access/model`,
        headers: { ...as(who, owner!.teamId), ...ORIGIN },
        payload: { modelTier: "sonnet" },
      });
    assert.equal((await put(member!)).statusCode, 403);
    assert.equal((await put(moderator!)).statusCode, 200);
    const view = await app.inject({
      method: "GET",
      url: `/me/projects/${repoId}/access`,
      headers: as(member!, owner!.teamId),
    });
    assert.equal((view.json() as { modelTier: string }).modelTier, "sonnet");
    // "Not a bug": open to members (404 because there's no problem, not a permission error)
    const dismiss = await app.inject({
      method: "POST",
      url: `/me/projects/${repoId}/bugs/00000000-0000-4000-8000-000000000000/dismiss`,
      headers: { ...as(member!, owner!.teamId), ...ORIGIN },
    });
    assert.equal(dismiss.statusCode, 404);
  });

  it("moderators and owners change the report language; it shows in settings and the comment", async () => {
    const { owner, mod: moderator, member } = people as Record<string, Who>;
    const put = (who: Who, language: string) =>
      app.inject({
        method: "PUT",
        url: `/me/projects/${repoId}/access/report-language`,
        headers: { ...as(who, owner!.teamId), ...ORIGIN },
        payload: { language },
      });
    const view = async () =>
      (
        (
          await app.inject({
            method: "GET",
            url: `/me/projects/${repoId}/access`,
            headers: as(member!, owner!.teamId),
          })
        ).json() as { reportLanguage: string }
      ).reportLanguage;
    assert.equal(await view(), "en");
    assert.equal((await put(member!, "tr")).statusCode, 403);
    assert.equal((await put(moderator!, "de")).statusCode, 400);
    assert.equal((await put(moderator!, "tr")).statusCode, 200);
    assert.equal(await view(), "tr");
    const { reportLanguageOf } = await import("../i18n");
    assert.equal(await reportLanguageOf(repoId), "tr");
    assert.equal(await reportLanguageOf(null), "en");
    assert.equal((await put(owner!, "en")).statusCode, 200);
    assert.equal(await view(), "en");
  });

  it("README badge: opens with the token, shows the latest test, the old link stops after regenerating", async () => {
    const { owner, mod: moderator, member } = people as Record<string, Who>;
    const { db, schema } = mod;
    const call = (who: Who, method: "POST" | "DELETE", headers: object = ORIGIN) =>
      app.inject({
        method,
        url: `/me/projects/${repoId}/access/badge`,
        headers: { ...as(who, owner!.teamId), ...headers },
      });
    const badge = async (token: string) => {
      const res = await app.inject({ method: "GET", url: `/badge/${token}.svg` });
      return { status: res.statusCode, type: res.headers["content-type"], body: res.body };
    };
    assert.equal((await call(member!, "POST")).statusCode, 403);
    assert.equal((await call(moderator!, "POST", {})).statusCode, 403);
    const created = await call(moderator!, "POST");
    assert.equal(created.statusCode, 200);
    const token = (created.json() as { badgeToken: string }).badgeToken;
    assert.match(token, /^[A-Za-z0-9_-]{24}$/);
    const seen = (
      await app.inject({
        method: "GET",
        url: `/me/projects/${repoId}/access`,
        headers: as(member!, owner!.teamId),
      })
    ).json() as { badgeToken: string | null };
    assert.equal(seen.badgeToken, token);

    let b = await badge(token);
    assert.equal(b.status, 200);
    assert.match(String(b.type), /^image\/svg\+xml/);
    assert.match(
      String(
        (await app.inject({ method: "GET", url: `/badge/${token}.svg` })).headers["cache-control"],
      ),
      /max-age=300/,
    );
    // The PR test passed, then the live-site test failed: the live-site test wins
    const base = { flowName: "x", instructions: "x", baseUrl: "https://shop.test", repoId };
    // After the earlier tests' runs
    const t0 = Date.now() + 60_000;
    await db.insert(schema.runs).values([
      { ...base, status: "passed", prNumber: 5, createdAt: new Date(t0 - 3000) },
      { ...base, status: "failed", prNumber: null, createdAt: new Date(t0 - 2000) },
      // Running and cancelled tests don't count
      { ...base, status: "running", prNumber: null, createdAt: new Date(t0 - 1000) },
      { ...base, status: "cancelled", prNumber: null, createdAt: new Date(t0) },
    ]);
    assert.match((await badge(token)).body, /detectline: failing/);
    await db.insert(schema.runs).values({
      ...base,
      status: "passed",
      prNumber: null,
      createdAt: new Date(t0 + 1000),
    });
    assert.match((await badge(token)).body, /detectline: passing/);

    // A new link closes the old one; turning it off disables both
    const renewed = ((await call(owner!, "POST")).json() as { badgeToken: string }).badgeToken;
    assert.notEqual(renewed, token);
    b = await badge(token);
    assert.equal(b.status, 404);
    assert.match(b.body, /not found/);
    assert.match((await badge(renewed)).body, /passing/);
    assert.equal((await call(owner!, "DELETE")).statusCode, 200);
    assert.equal((await badge(renewed)).status, 404);
    // Malformed requests
    assert.equal((await badge("../../etc")).status, 404);
    assert.equal((await app.inject({ method: "GET", url: `/badge/${renewed}` })).statusCode, 404);
    await db
      .delete(schema.runs)
      .where(mod.sql`${schema.runs.repoId} = ${repoId} and ${schema.runs.flowName} = 'x'`);
  });

  it("only the owner changes the auto-approve limit; it shows in settings", async () => {
    const { owner, mod: moderator, member } = people as Record<string, Who>;
    const put = (who: Who, maxUsd: number | null) =>
      app.inject({
        method: "PUT",
        url: `/me/projects/${repoId}/access/auto-approve`,
        headers: { ...as(who, owner!.teamId), ...ORIGIN },
        payload: { maxUsd },
      });
    assert.equal((await put(member!, 1)).statusCode, 403);
    assert.equal((await put(moderator!, 1)).statusCode, 403);
    assert.equal((await put(owner!, 0)).statusCode, 400);
    assert.equal((await put(owner!, 1.234)).statusCode, 200);
    const view = async () =>
      (
        (
          await app.inject({
            method: "GET",
            url: `/me/projects/${repoId}/access`,
            headers: as(member!, owner!.teamId),
          })
        ).json() as { autoApproveMaxUsd: number | null }
      ).autoApproveMaxUsd;
    assert.equal(await view(), 1.23);
    assert.equal((await put(owner!, null)).statusCode, 200);
    assert.equal(await view(), null);
    // The PR comment says it started automatically
    const { renderApprovalComment } = await import("../github/approvals");
    const a = {
      id: "00000000-0000-4000-8000-000000000001",
      repoFullName: "acme/shop",
      prNumber: 4,
      headSha: "abcdef1234567",
      previewUrl: "https://shop-git-x.vercel.app",
      instructions: "x",
      estimateUsd: 0.4,
      status: "approved",
      trigger: "auto",
      decidedBy: "ali",
      autoApproved: true,
      devices: ["desktop"],
      modelTier: "haiku",
    } as unknown as Parameters<typeof renderApprovalComment>[0];
    assert.match(
      renderApprovalComment(a),
      /Started automatically for @ali: the estimate is within the project's auto-run limit\. Testing/,
    );
    assert.match(
      renderApprovalComment({ ...a, autoApproved: false }),
      /Approved by @ali\. Testing/,
    );
  });

  it("roles: only the owner changes them; a moderator removes members only; removed people lose access", async () => {
    const { owner, mod: moderator, member } = people as Record<string, Who>;
    const patch = (who: Who, target: Who, role: string) =>
      app.inject({
        method: "PATCH",
        url: `/me/team/members/${target.id}`,
        headers: { ...as(who, owner!.teamId), ...ORIGIN },
        payload: { role, password: "password-123" },
      });
    const remove = (who: Who, target: Who) =>
      app.inject({
        method: "DELETE",
        url: `/me/team/members/${target.id}`,
        headers: { ...as(who, owner!.teamId), ...ORIGIN },
        payload: { password: "password-123" },
      });
    assert.equal((await patch(moderator!, member!, "moderator")).statusCode, 403);
    // Changing a role requires re-authentication (teams/step-up.ts)
    const noPw = await app.inject({
      method: "PATCH",
      url: `/me/team/members/${member!.id}`,
      headers: { ...as(owner!, owner!.teamId), ...ORIGIN },
      payload: { role: "moderator" },
    });
    assert.deepEqual([noPw.statusCode, noPw.json().error], [400, "password_required"]);
    assert.equal((await patch(owner!, member!, "owner")).statusCode, 403);
    assert.equal((await patch(owner!, member!, "moderator")).statusCode, 200);
    // A moderator can't remove a member who is now a moderator; the owner can
    assert.equal((await remove(moderator!, member!)).statusCode, 403);
    assert.equal((await remove(moderator!, owner!)).statusCode, 403);
    assert.equal((await remove(owner!, member!)).statusCode, 200);
    const gone = await app.inject({
      method: "GET",
      url: `/runs/${runId}`,
      headers: as(member!, owner!.teamId),
    });
    assert.equal(gone.statusCode, 404);
    // The owner can't leave
    assert.equal((await remove(owner!, owner!)).statusCode, 403);
  });

  it("team deletion: not while an installation is connected", async () => {
    const { owner, mod: moderator } = people as Record<string, Who>;
    const del = (who: Who) =>
      app.inject({
        method: "DELETE",
        url: "/me/team",
        headers: { ...as(who, owner!.teamId), ...ORIGIN },
      });
    assert.equal((await del(moderator!)).statusCode, 403);
    assert.deepEqual([(await del(owner!)).statusCode], [409]);
  });

  it("profile: the owner changes description and logo; only members see the logo (moderator yes, outsider no)", async () => {
    const { owner, mod: moderator, outsider } = people as Record<string, Who>;
    const tid = owner!.teamId;
    const patch = (who: Who, body: unknown) =>
      app.inject({
        method: "PATCH",
        url: "/me/team",
        headers: { ...as(who, tid), ...ORIGIN },
        payload: body as object,
      });
    assert.equal((await patch(moderator!, { description: "x" })).statusCode, 403);
    assert.equal((await patch(owner!, { description: "Checkout QA" })).statusCode, 200);
    assert.equal((await patch(owner!, {})).statusCode, 400);

    const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
    const put = (who: Who, dataUrl: string) =>
      app.inject({
        method: "PUT",
        url: "/me/team/logo",
        headers: { ...as(who, tid), ...ORIGIN },
        payload: { dataUrl },
      });
    const pngUrl = `data:image/png;base64,${png.toString("base64")}`;
    assert.equal((await put(moderator!, pngUrl)).statusCode, 403);
    const svg = `data:image/svg+xml;base64,${Buffer.from("<svg/>").toString("base64")}`;
    assert.equal((await put(owner!, svg)).statusCode, 400);
    const ok = await put(owner!, pngUrl);
    assert.equal(ok.statusCode, 200);

    const teamsRes = await app.inject({
      method: "GET",
      url: "/me/teams",
      headers: as(moderator!, tid),
    });
    const active = (teamsRes.json() as { active: { description: string; logoUrl: string } }).active;
    assert.equal(active.description, "Checkout QA");
    assert.equal(active.logoUrl, (ok.json() as { logoUrl: string }).logoUrl);

    const logo = (who: Who) =>
      app.inject({ method: "GET", url: `/me/teams/${tid}/logo`, headers: as(who) });
    const seen = await logo(moderator!);
    assert.equal(seen.statusCode, 200);
    assert.equal(seen.headers["content-type"], "image/png");
    assert.deepEqual(seen.rawPayload, png);
    assert.equal((await logo(outsider!)).statusCode, 404);

    const del = await app.inject({
      method: "DELETE",
      url: "/me/team/logo",
      headers: { ...as(owner!, tid), ...ORIGIN },
    });
    assert.equal(del.statusCode, 200);
    assert.equal((await logo(moderator!)).statusCode, 404);
    const members = await app.inject({
      method: "GET",
      url: "/me/team/members",
      headers: as(owner!, tid),
    });
    assert.deepEqual((members.json() as { team: unknown }).team, {
      id: tid,
      name: (members.json() as { team: { name: string } }).team.name,
      personal: false,
      description: "Checkout QA",
      logoUrl: null,
    });
  });

  it("migration: an old account without a team moves to its own team; running again changes nothing", async () => {
    const { db, schema, migrate, sql } = mod;
    // A pre-teams account: user, installation and run with only a userId
    await db.execute(
      sql`insert into "user" (id, name, email, email_verified) values ('legacy-1', 'Legacy', 'legacy@team.test', true)`,
    );
    await db.insert(schema.githubInstallations).values({
      id: 888,
      accountLogin: "legacy",
      accountType: "User",
      userId: "legacy-1",
    });
    await db.insert(schema.runs).values({
      userId: "legacy-1",
      flowName: "old",
      instructions: "Old run.",
      baseUrl: "https://old.test",
      status: "passed",
    });

    const first = await migrate.migrateToTeams();
    assert.deepEqual(first, {
      converted: 0,
      teams: 1,
      installations: 1,
      runs: 1,
    });
    const second = await migrate.migrateToTeams();
    assert.deepEqual(second, {
      converted: 0,
      teams: 0,
      installations: 0,
      runs: 0,
    });

    const team = await db.execute<{ team_id: string; role: string }>(
      sql`select team_id, role from team_members where user_id = 'legacy-1'`,
    );
    assert.equal(team.rows.length, 1);
    assert.equal(team.rows[0]!.role, "owner");
    const [legacyRun] = await db
      .select({ teamId: schema.runs.teamId })
      .from(schema.runs)
      .where(sql`${schema.runs.userId} = 'legacy-1'`);
    assert.equal(legacyRun!.teamId, team.rows[0]!.team_id);
  });

  it("migration: a team auto-created at sign-up becomes the personal account; teams with members or created later stay", async () => {
    const { db, schema, migrate, sql } = mod;
    const { eq } = await import("drizzle-orm");
    // Old behavior: "X's team" was created at sign-up (no team.created in the audit log)
    const mkUser = async (id: string, name: string) => {
      await db.execute(
        sql`insert into "user" (id, name, email, email_verified) values (${id}, ${name}, ${`${id}@team.test`}, true)`,
      );
      const [t] = await db
        .insert(schema.teams)
        .values({ name: `${name}'s team`, createdBy: id, approvalPolicy: "request" })
        .returning({ id: schema.teams.id });
      await db.insert(schema.teamMembers).values({ teamId: t!.id, userId: id, role: "owner" });
      return t!.id;
    };
    const solo = await mkUser("old-solo", "Solo");
    // A second, manually created team (has a team.created entry) stays a team
    const [manual] = await db
      .insert(schema.teams)
      .values({ name: "Side project", createdBy: "old-solo" })
      .returning({ id: schema.teams.id });
    await db
      .insert(schema.teamMembers)
      .values({ teamId: manual!.id, userId: "old-solo", role: "owner" });
    await db.insert(schema.teamAuditLog).values({
      teamId: manual!.id,
      actorUserId: "old-solo",
      actorLabel: "Solo",
      action: "team.created",
    });
    // The first team where they invited someone stays a team too; an empty personal account is created
    const shared = await mkUser("old-shared", "Shared");
    await db
      .insert(schema.teamMembers)
      .values({ teamId: shared, userId: people.member!.id, role: "member" });

    const r = await migrate.migrateToTeams();
    assert.equal(r.converted, 1);
    assert.equal(r.teams, 1);
    const row = async (id: string) =>
      (await db.select().from(schema.teams).where(eq(schema.teams.id, id)))[0]!;
    assert.equal((await row(solo)).personal, true);
    assert.equal((await row(solo)).name, "Solo");
    assert.equal((await row(manual!.id)).personal, false);
    assert.equal((await row(shared)).personal, false);
    const sharedPersonal = await db
      .select({ id: schema.teams.id })
      .from(schema.teams)
      .where(sql`created_by = 'old-shared' and personal`);
    assert.equal(sharedPersonal.length, 1);
    // Running again changes nothing
    const again = await migrate.migrateToTeams();
    assert.equal(again.converted + again.teams, 0);
  });

  // ---- GitHub identity and the approval rule ----

  /** Stands in for GitHub's installation client: answers the permission question, collects posted comments. */
  function fakeGithub(permission: string) {
    const comments: string[] = [];
    return {
      comments,
      gh: {
        request: async (route: string, params: { body?: string }) => {
          if (route.includes("/permission")) return { data: { permission } };
          if (route.includes("/comments")) comments.push(String(params.body));
          return { data: {} };
        },
      } as never,
    };
  }
  const repo = "acme/shop";
  const prOf = (headRepo: string, user: { type: string; login: string }) => ({
    state: "open",
    title: "Change",
    body: null,
    head: { sha: "abc", repo: { full_name: headRepo } },
    user,
  });
  const samePr = prOf(repo, { type: "User", login: "dev" });
  const forkPr = prOf("mallory/shop", { type: "User", login: "x" });
  let prNo = 100 + Math.floor(Math.random() * 1_000_000);
  const target = () => ({ installationId: 777, repoId, repoFullName: repo, prNumber: ++prNo });

  async function linkGithub(who: Who, githubId: number, login: string) {
    const { sql } = mod;
    await mod.db.execute(
      sql`insert into account (id, account_id, provider_id, user_id, created_at, updated_at)
          values (${`gh-${githubId}`}, ${String(githubId)}, 'github', ${who.id}, now(), now())`,
    );
    const { rememberGithubLogin } = await import("./github-identity");
    await rememberGithubLogin(githubId, login);
  }

  it("new teams use 'request'; on a personal account only the owner approves ('members')", async () => {
    const { db, sql } = mod;
    const { owner } = people as Record<string, Who>;
    const rows = await db.execute<{ approval_policy: string }>(
      sql`select approval_policy from teams where id = ${owner!.teamId}`,
    );
    assert.equal(rows.rows[0]!.approval_policy, "request");
    const legacy = await db.execute<{ approval_policy: string }>(
      sql`select t.approval_policy from teams t join team_members tm on tm.team_id = t.id where tm.user_id = 'legacy-1'`,
    );
    assert.equal(legacy.rows[0]!.approval_policy, "members");
    const created = await app.inject({
      method: "POST",
      url: "/me/teams",
      headers: { ...as(owner!), ...ORIGIN },
      payload: { name: "Second team" },
    });
    const team = await db.execute<{ approval_policy: string }>(
      sql`select approval_policy from teams where id = ${(created.json() as { id: string }).id}`,
    );
    assert.equal(team.rows[0]!.approval_policy, "request");
  });

  it("approval rule: GitHub identity maps to team membership; a request opens for non-members", async () => {
    const { judge, explainDenied } = await import("../github/decisions");
    const { owner, outsider } = people as Record<string, Who>;
    await linkGithub(owner!, 5001, "ayse-gh");
    await linkGithub(outsider!, 5003, "ali-gh");
    const log = { info() {}, error() {}, warn() {} } as never;

    // Member: passes, recorded as the approving Detectline user
    const g1 = fakeGithub("write");
    const v1 = await judge(g1.gh, target(), { login: "ayse-gh", id: 5001, type: "User" }, samePr);
    assert.deepEqual(v1.gate, { ok: true, asMember: true });
    assert.equal(v1.userId, owner!.id);

    // Not a member, account linked ("request"): the test doesn't start, a join request opens, the PR is told
    const g2 = fakeGithub("write");
    const t2 = target();
    const ali = { login: "ali-gh", id: 5003, type: "User" };
    const v2 = await judge(g2.gh, t2, ali, samePr);
    assert.deepEqual(v2.gate, { ok: false, reason: "member_required", joinRequest: true });
    if (v2.gate.ok) throw new Error("unexpected");
    await explainDenied(g2.gh, t2, ali, v2.gate, v2.team, "approve", log);
    assert.equal(g2.comments.length, 1);
    assert.match(
      g2.comments[0]!,
      /@ali-gh you aren't a member .* We've asked the team's owner and moderators/,
    );
    // One comment per person per PR per day
    await explainDenied(g2.gh, t2, ali, v2.gate, v2.team, "approve", log);
    assert.equal(g2.comments.length, 1);

    // Account not linked: no request can open, GitHub sign-in is suggested
    const g3 = fakeGithub("write");
    const t3 = target();
    const stranger = { login: "stranger", id: 9999, type: "User" };
    const v3 = await judge(g3.gh, t3, stranger, samePr);
    if (v3.gate.ok) throw new Error("unexpected");
    await explainDenied(g3.gh, t3, stranger, v3.gate, v3.team, "approve", log);
    assert.match(g3.comments[0]!, /sign in at .*\/sign-in with GitHub/);

    // Without write access even a member doesn't pass
    const g4 = fakeGithub("read");
    const v4 = await judge(g4.gh, target(), { login: "ayse-gh", id: 5001, type: "User" }, samePr);
    assert.deepEqual(v4.gate, { ok: false, reason: "no_write", joinRequest: false });
  });

  it("approval rule: with 'anyone' a fork PR needs a member; with 'members' no request opens", async () => {
    const { judge, explainDenied } = await import("../github/decisions");
    const { db, schema, sql } = mod;
    const { owner } = people as Record<string, Who>;
    const log = { info() {}, error() {}, warn() {} } as never;
    const stranger = { login: "stranger2", id: 9998, type: "User" };
    const setPolicy = (p: string) =>
      db.execute(sql`update teams set approval_policy = ${p} where id = ${owner!.teamId}`);

    await setPolicy("anyone");
    const g1 = fakeGithub("write");
    assert.deepEqual((await judge(g1.gh, target(), stranger, samePr)).gate, {
      ok: true,
      asMember: false,
    });
    const t2 = target();
    const v2 = await judge(g1.gh, t2, stranger, forkPr);
    assert.deepEqual(v2.gate, { ok: false, reason: "member_required", joinRequest: false });
    if (v2.gate.ok) throw new Error("unexpected");
    await explainDenied(g1.gh, t2, stranger, v2.gate, v2.team, "approve", log);
    assert.match(
      g1.comments[0]!,
      /comes from a fork or a bot, so a member of .* needs to approve the run/,
    );

    await setPolicy("members");
    const g3 = fakeGithub("write");
    const t3 = target();
    const v3 = await judge(g3.gh, t3, stranger, samePr);
    assert.deepEqual(v3.gate, { ok: false, reason: "members_only", joinRequest: false });
    if (v3.gate.ok) throw new Error("unexpected");
    await explainDenied(g3.gh, t3, stranger, v3.gate, v3.team, "request", log);
    assert.match(g3.comments[0]!, /only members of .* can request Detectline runs/);

    await setPolicy("request");
    void schema;
  });

  it("only the owner changes the policy; a join request makes a member in one click; members' GitHub names show", async () => {
    const { owner, mod: moderator, outsider } = people as Record<string, Who>;
    const patch = (who: Who, policy: string) =>
      app.inject({
        method: "PATCH",
        url: "/me/team/approval-policy",
        headers: { ...as(who, owner!.teamId), ...ORIGIN },
        payload: { policy },
      });
    assert.equal((await patch(moderator!, "anyone")).statusCode, 403);
    assert.equal((await patch(owner!, "members")).statusCode, 200);
    assert.equal((await patch(owner!, "request")).statusCode, 200);

    const view = async (who: Who) =>
      (
        await app.inject({
          method: "GET",
          url: "/me/team/members",
          headers: as(who, owner!.teamId),
        })
      ).json() as {
        approvalPolicy: string;
        members: { email: string; githubLogin: string | null }[];
        joinRequests: { id: string; githubLogin: string }[];
      };
    const v = await view(moderator!);
    assert.equal(v.approvalPolicy, "request");
    assert.equal(v.members.find((m) => m.email === owner!.email)?.githubLogin, "ayse-gh");
    const jr = v.joinRequests.find((r) => r.githubLogin === "ali-gh");
    assert.ok(jr, "ali's join request is listed");

    const accept = await app.inject({
      method: "POST",
      url: `/me/team/join-requests/${jr!.id}/accept`,
      headers: { ...as(moderator!, owner!.teamId), ...ORIGIN },
    });
    assert.equal(accept.statusCode, 200);
    const teams = await app.inject({
      method: "GET",
      url: "/me/teams",
      headers: as(outsider!, owner!.teamId),
    });
    assert.equal((teams.json() as { active: { id: string; role: string } }).active.role, "member");
    // An accepted request isn't processed again
    const again = await app.inject({
      method: "POST",
      url: `/me/team/join-requests/${jr!.id}/decline`,
      headers: { ...as(moderator!, owner!.teamId), ...ORIGIN },
    });
    assert.equal(again.statusCode, 404);

    const gh = await app.inject({ method: "GET", url: "/me/github", headers: as(owner!) });
    assert.deepEqual(
      {
        linked: (gh.json() as { linked: boolean }).linked,
        login: (gh.json() as { login: string }).login,
      },
      { linked: true, login: "ayse-gh" },
    );
  });

  // ---- Monthly spending limit per member ----

  it("the owner sets limits for moderators and members, a moderator only for members; members see their own spending", async () => {
    const { owner, mod: moderator, outsider } = people as Record<string, Who>;
    const setLimit = (who: Who, target: Who, monthlyLimitUsd: number | null) =>
      app.inject({
        method: "PATCH",
        url: `/me/team/members/${target.id}/limit`,
        headers: { ...as(who, owner!.teamId), ...ORIGIN },
        payload: { monthlyLimitUsd },
      });
    assert.equal((await setLimit(moderator!, outsider!, 20)).statusCode, 200);
    assert.equal((await setLimit(moderator!, moderator!, 50)).statusCode, 403);
    assert.equal((await setLimit(owner!, moderator!, 50)).statusCode, 200);
    assert.equal((await setLimit(owner!, owner!, 50)).statusCode, 403);
    assert.equal((await setLimit(outsider!, outsider!, 100)).statusCode, 403);
    assert.equal((await setLimit(owner!, outsider!, -1)).statusCode, 400);

    const view = (
      await app.inject({
        method: "GET",
        url: "/me/team/members",
        headers: as(outsider!, owner!.teamId),
      })
    ).json() as {
      members: {
        email: string;
        monthlyLimitUsd: number | null;
        spentThisMonthUsd: number | null;
      }[];
    };
    const me = view.members.find((m) => m.email === outsider!.email)!;
    const other = view.members.find((m) => m.email === moderator!.email)!;
    assert.deepEqual([me.monthlyLimitUsd, me.spentThisMonthUsd], [20, 0]);
    assert.deepEqual([other.monthlyLimitUsd, other.spentThisMonthUsd], [null, null]);
  });

  it("spending: the cost or held amount of tests they approved this month; over the limit it doesn't pass", async () => {
    const { db, schema, sql } = mod;
    const { owner, outsider } = people as Record<string, Who>;
    const limits = await import("./spend-limits");
    const now = new Date();
    const lastMonth = new Date(limits.monthStart(now).getTime() - 86_400_000);
    const run = (over: Record<string, unknown>) => ({
      teamId: owner!.teamId,
      triggeredByUserId: outsider!.id,
      flowName: "pr",
      instructions: "Test the PR.",
      baseUrl: "https://shop.test",
      status: "passed",
      ...over,
    });
    await db.insert(schema.runs).values([
      run({ costUsd: 3, reservedUsd: 4 }),
      run({ status: "running", reservedUsd: 2 }),
      run({ costUsd: 10, createdAt: lastMonth }),
      // Someone else's approval doesn't count
      run({ costUsd: 7, triggeredByUserId: owner!.id }),
    ]);
    assert.equal(await limits.spentThisMonth(owner!.teamId, outsider!.id), 5);

    // Limit 6: 1 dollar passes, 1.5 doesn't
    await db
      .update(schema.teamMembers)
      .set({ monthlyLimitUsd: 6 })
      .where(sql`team_id = ${owner!.teamId} and user_id = ${outsider!.id}`);
    const check = (amountUsd: number, userId = outsider!.id) =>
      db.transaction((tx) =>
        limits.checkMemberLimit(tx, { teamId: owner!.teamId, userId, amountUsd }),
      );
    assert.deepEqual(await check(1), { ok: true });
    assert.deepEqual(await check(1.5), { ok: false, role: "member", limitUsd: 6, spentUsd: 5 });
    // The owner has no limit
    assert.deepEqual(await check(1_000, owner!.id), { ok: true });

    // Message to the PR: who should approve
    const { limitReachedText } = await import("../github/decisions");
    assert.equal(
      limitReachedText("ali-gh", 1.5, { ok: false, role: "member", limitUsd: 6, spentUsd: 5 }),
      "@ali-gh this run needs $1.50, which would go over your monthly Detectline limit on this team ($5.00 of $6.00 used this month), so it wasn't started. A moderator or the team owner needs to approve it.",
    );
    assert.match(
      limitReachedText("mod-gh", 1, { ok: false, role: "moderator", limitUsd: 1, spentUsd: 1 }),
      /The team owner needs to approve it/,
    );
  });

  it("two concurrent approvals can't exceed the limit together (team lock)", async () => {
    const { db, schema, sql } = mod;
    const { owner, outsider } = people as Record<string, Who>;
    const limits = await import("./spend-limits");
    const { lockTeam } = await import("../costs");
    // Spent 5, limit 6.5: only one of two 1-dollar approvals fits
    await db
      .update(schema.teamMembers)
      .set({ monthlyLimitUsd: 6.5 })
      .where(sql`team_id = ${owner!.teamId} and user_id = ${outsider!.id}`);
    const approve = () =>
      db.transaction(async (tx) => {
        await lockTeam(tx, owner!.teamId);
        const c = await limits.checkMemberLimit(tx, {
          teamId: owner!.teamId,
          userId: outsider!.id,
          amountUsd: 1,
        });
        if (!c.ok) return false;
        // Approval: the run row is created with the held amount (same order as decide)
        await new Promise((r) => setTimeout(r, 50));
        await tx.insert(schema.runs).values({
          teamId: owner!.teamId,
          triggeredByUserId: outsider!.id,
          flowName: "pr",
          instructions: "Test the PR.",
          baseUrl: "https://shop.test",
          status: "queued",
          reservedUsd: 1,
        });
        return true;
      });
    const results = await Promise.all([approve(), approve()]);
    assert.deepEqual(results.sort(), [false, true]);
    assert.equal(await limits.spentThisMonth(owner!.teamId, outsider!.id), 6);
  });

  it("team monthly limit: all tests started this month count; empty = no limit", async () => {
    const { db, schema, sql } = mod;
    const { owner } = people as Record<string, Who>;
    const limits = await import("./spend-limits");
    const spent = await limits.teamSpentThisMonth(owner!.teamId);
    assert.ok(spent >= 13, "runs from the member limit test count (last month's don't)");
    const check = (amountUsd: number) =>
      db.transaction((tx) => limits.checkTeamLimit(tx, { teamId: owner!.teamId, amountUsd }));
    assert.deepEqual(await check(1_000), { ok: true }, "no limit");
    await db
      .update(schema.teams)
      .set({ monthlyLimitUsd: spent + 2 })
      .where(sql`id = ${owner!.teamId}`);
    assert.deepEqual(await check(2), { ok: true });
    assert.deepEqual(await check(2.5), { ok: false, limitUsd: spent + 2, spentUsd: spent });

    const res = await app.inject({
      method: "PATCH",
      url: "/me/team/monthly-limit",
      headers: { ...as(owner!, owner!.teamId), ...ORIGIN },
      payload: { monthlyLimitUsd: 50.555 },
    });
    assert.equal(res.statusCode, 200);
    const usage = await app.inject({
      method: "GET",
      url: "/me/usage",
      headers: as(owner!, owner!.teamId),
    });
    assert.deepEqual(
      [usage.json().monthlyLimitUsd, usage.json().spentThisMonthUsd],
      [50.56, spent],
    );
    const off = await app.inject({
      method: "PATCH",
      url: "/me/team/monthly-limit",
      headers: { ...as(owner!, owner!.teamId), ...ORIGIN },
      payload: { monthlyLimitUsd: null },
    });
    assert.equal(off.statusCode, 200);
    assert.deepEqual(await check(1_000), { ok: true });

    const { teamLimitReachedText } = await import("../github/decisions");
    assert.match(
      teamLimitReachedText("ali-gh", 2.5, { ok: false, limitUsd: 15, spentUsd: 13 }),
      /^@ali-gh this run needs \$2\.50, which would go over the team's monthly Detectline limit \(\$13\.00 of \$15\.00 used this month\)/,
    );
  });

  it("the month starts in Istanbul time", async () => {
    const { monthStart } = await import("./spend-limits");
    // 30 Nov 22:30 UTC = 1 Dec 01:30 Istanbul: the month is December
    assert.equal(
      monthStart(new Date("2026-11-30T22:30:00Z")).toISOString(),
      "2026-11-30T21:00:00.000Z",
    );
    assert.equal(
      monthStart(new Date("2026-11-30T20:30:00Z")).toISOString(),
      "2026-10-31T21:00:00.000Z",
    );
  });

  it("two-step verification requirement: members without it are locked out but can leave; a GitHub account counts", async () => {
    const { schema, db } = mod;
    const { eq, and } = await import("drizzle-orm");
    const owner = await signUpWithTeam("tf-owner");
    const member = await signUp("tf-member");
    const gh = await signUp("tf-github");
    for (const who of [member, gh]) {
      await db
        .insert(schema.teamMembers)
        .values({ teamId: owner.teamId, userId: who.id, role: "member" });
    }
    const patch = (who: Who, requireTwoFactor: boolean) =>
      app.inject({
        method: "PATCH",
        url: "/me/team/security",
        headers: { ...as(who, owner.teamId), ...ORIGIN },
        payload: { requireTwoFactor, password: "password-123" },
      });
    const members = (who: Who) =>
      app.inject({ method: "GET", url: "/me/team/members", headers: as(who, owner.teamId) });

    // The owner can't require it without turning it on; a member can't at all
    assert.equal((await patch(owner, true)).statusCode, 409);
    assert.equal((await patch(member, true)).statusCode, 403);
    await db
      .update(schema.user)
      .set({ twoFactorEnabled: true })
      .where(eq(schema.user.id, owner.id));
    assert.equal((await patch(owner, true)).statusCode, 200);

    // A member without it can't access the team's data but sees their teams
    const blocked = await members(member);
    assert.equal(blocked.statusCode, 403);
    assert.equal((blocked.json() as { error: string }).error, "two_factor_required");
    const teamsRes = await app.inject({
      method: "GET",
      url: "/me/teams",
      headers: as(member, owner.teamId),
    });
    assert.equal(teamsRes.statusCode, 200);
    assert.equal((teamsRes.json() as { twoFactorBlocked: boolean }).twoFactorBlocked, true);
    // No block in their own team (which doesn't require 2FA)
    const own = await app.inject({
      method: "GET",
      url: "/me/team/members",
      headers: as(member, member.teamId),
    });
    assert.equal(own.statusCode, 200);

    // A GitHub-only account (no password) meets the requirement
    await db
      .delete(schema.account)
      .where(and(eq(schema.account.userId, gh.id), eq(schema.account.providerId, "credential")));
    assert.equal((await members(gh)).statusCode, 200);

    // The owner sees who hasn't turned it on
    const view = (await members(owner)).json() as {
      requireTwoFactor: boolean;
      members: { userId: string; twoFactor: boolean | null }[];
    };
    assert.equal(view.requireTwoFactor, true);
    const tf = Object.fromEntries(view.members.map((m) => [m.userId, m.twoFactor]));
    assert.equal(tf[owner.id], true);
    assert.equal(tf[member.id], false);
    assert.equal(tf[gh.id], true);

    // A locked member can't remove others but can leave
    const removeOther = await app.inject({
      method: "DELETE",
      url: `/me/team/members/${gh.id}`,
      headers: { ...as(member, owner.teamId), ...ORIGIN },
    });
    assert.equal(removeOther.statusCode, 403);

    // Access returns after turning on 2FA
    await db
      .update(schema.user)
      .set({ twoFactorEnabled: true })
      .where(eq(schema.user.id, member.id));
    assert.equal((await members(member)).statusCode, 200);
    await db
      .update(schema.user)
      .set({ twoFactorEnabled: false })
      .where(eq(schema.user.id, member.id));
    const leave = await app.inject({
      method: "DELETE",
      url: `/me/team/members/${member.id}`,
      headers: { ...as(member, owner.teamId), ...ORIGIN },
    });
    assert.equal(leave.statusCode, 200);

    // Removing the requirement needs re-authentication
    const offNoPw = await app.inject({
      method: "PATCH",
      url: "/me/team/security",
      headers: { ...as(owner, owner.teamId), ...ORIGIN },
      payload: { requireTwoFactor: false },
    });
    assert.deepEqual([offNoPw.statusCode, offNoPw.json().error], [400, "password_required"]);
    // Once turned off everyone has access
    assert.equal((await patch(owner, false)).statusCode, 200);
  });

  it("audit log: actions are recorded, owners and moderators see it, paginated", async () => {
    const { schema, db } = mod;
    const { eq } = await import("drizzle-orm");
    const owner = await signUpWithTeam("au-owner");
    const member = await signUp("au-member");
    await db
      .insert(schema.teamMembers)
      .values({ teamId: owner.teamId, userId: member.id, role: "member" });
    const send = (method: "PATCH" | "POST" | "DELETE", url: string, payload?: unknown) =>
      app.inject({
        method,
        url,
        headers: { ...as(owner, owner.teamId), ...ORIGIN },
        payload: payload as object,
      });

    assert.equal(
      (await send("PATCH", "/me/team/approval-policy", { policy: "members" })).statusCode,
      200,
    );
    const inv = await send("POST", "/me/team/invitations", {
      email: "au-new@team.test",
      role: "member",
    });
    assert.equal(inv.statusCode, 201);
    assert.equal(
      (await send("DELETE", `/me/team/invitations/${(inv.json() as { id: string }).id}`))
        .statusCode,
      200,
    );
    assert.equal(
      (
        await send("PATCH", `/me/team/members/${member.id}`, {
          role: "moderator",
          password: "password-123",
        })
      ).statusCode,
      200,
    );
    await db
      .update(schema.user)
      .set({ twoFactorEnabled: true })
      .where(eq(schema.user.id, owner.id));
    assert.equal(
      (await send("PATCH", "/me/team/security", { requireTwoFactor: true })).statusCode,
      200,
    );
    const { audit } = await import("./audit");
    await audit({
      teamId: owner.teamId,
      actor: { label: "Detectline" },
      action: "team_limit.changed",
      details: { monthlyLimitUsd: 50 },
    });

    const read = (who: Who, query = "") =>
      app.inject({ method: "GET", url: `/me/team/audit${query}`, headers: as(who, owner.teamId) });
    const res = await read(owner);
    assert.equal(res.statusCode, 200);
    const body = res.json() as {
      entries: {
        actor: string;
        action: string;
        target: string | null;
        details: Record<string, unknown> | null;
        at: string;
      }[];
      more: boolean;
    };
    assert.deepEqual(
      body.entries.map((e) => e.action),
      [
        "team_limit.changed",
        "two_factor.changed",
        "member.role_changed",
        "invitation.revoked",
        "member.invited",
        "approval_policy.changed",
        "team.created",
      ],
    );
    const role = body.entries.find((e) => e.action === "member.role_changed")!;
    assert.equal(role.actor, "au-owner");
    assert.equal(role.target, "au-member");
    assert.deepEqual(role.details, { from: "member", to: "moderator" });
    assert.equal(body.entries[0]!.actor, "Detectline");
    assert.equal(
      body.entries.find((e) => e.action === "member.invited")!.target,
      "au-new@team.test",
    );

    // A moderator sees it (their 2FA is on since the team requires it); pagination
    await db
      .update(schema.user)
      .set({ twoFactorEnabled: true })
      .where(eq(schema.user.id, member.id));
    const page1 = (await read(member, "?limit=2")).json() as typeof body;
    assert.equal(page1.entries.length, 2);
    assert.equal(page1.more, true);
    const page2 = (
      await read(member, `?limit=10&before=${encodeURIComponent(page1.entries[1]!.at)}`)
    ).json() as typeof body;
    assert.equal(page2.entries[0]!.action, "member.role_changed");
    // A member can't see it
    await db
      .update(schema.teamMembers)
      .set({ role: "member" })
      .where(eq(schema.teamMembers.userId, member.id));
    assert.equal((await read(member)).statusCode, 403);
  });
});
