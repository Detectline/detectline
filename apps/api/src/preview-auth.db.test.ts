/**
 * Password-protected preview access (Basic auth, Cloudflare Access), end to end: a real Postgres
 * (TEST_DATABASE_URL). Saving, only the username / Client ID shown on screen, going to the worker
 * decrypted, and permissions. Skipped without a database; doesn't empty the tables.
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
      "select 1 from information_schema.columns where table_name = 'repo_settings' and column_name = 'basic_auth_user'",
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
  SECRETS_KEY: randomBytes(32).toString("base64"),
});

const ORIGIN = { origin: "http://localhost:3000" };

describe(
  "password-protected preview (with a database)",
  { skip: !ready && "TEST_DATABASE_URL not ready" },
  () => {
    let app: import("fastify").FastifyInstance;
    let db: typeof import("./db/client").db;
    let schema: typeof import("./db/schema");
    let eq: typeof import("drizzle-orm").eq;
    const run = randomUUID().slice(0, 8);
    const repoId = 700000 + Math.floor(Math.random() * 99999);
    const installId = 600000 + Math.floor(Math.random() * 99999);
    type Who = { cookie: string; id: string };
    let owner: Who;
    let member: Who;
    let teamId: string;

    async function signUp(name: string): Promise<Who> {
      const { auth } = await import("./auth");
      const { PRIVACY_POLICY_VERSION } = await import("@detectline/shared");
      const res = (await auth.api.signUpEmail({
        body: {
          name,
          email: `${name}-${run}@preview.test`,
          password: "password-123",
          privacyPolicyVersion: PRIVACY_POLICY_VERSION,
        },
        asResponse: true,
      } as never)) as Response;
      const data = (await res.json()) as { user: { id: string } };
      const cookie = res.headers
        .getSetCookie()
        .map((c) => c.split(";")[0])
        .join("; ");
      return { cookie, id: data.user.id };
    }

    const as = (who: Who) => ({ cookie: `${who.cookie}; dl_team=${teamId}`, ...ORIGIN });
    const put = (who: Who, path: string, payload: object) =>
      app.inject({
        method: "PUT",
        url: `/me/projects/${repoId}/access/${path}`,
        headers: as(who),
        payload,
      });

    before(async () => {
      ({ db } = await import("./db/client"));
      schema = await import("./db/schema");
      ({ eq } = await import("drizzle-orm"));
      const Fastify = (await import("fastify")).default;
      app = Fastify();
      await app.register((await import("./routes/access")).accessRoutes);
      await app.ready();
      owner = await signUp("owner");
      member = await signUp("member");
      // The team created at sign-up shows on the first request; find the owner's
      const { ensurePersonalAccount } = await import("./teams/context");
      await ensurePersonalAccount({
        id: owner.id,
        email: `owner-${run}@preview.test`,
        name: "owner",
      });
      const [m] = await db
        .select({ teamId: schema.teamMembers.teamId })
        .from(schema.teamMembers)
        .where(eq(schema.teamMembers.userId, owner.id));
      teamId = m!.teamId;
      await db.insert(schema.teamMembers).values({ teamId, userId: member.id, role: "member" });
      await db.insert(schema.githubInstallations).values({
        id: installId,
        accountLogin: `acme-${run}`,
        accountType: "Organization",
        teamId,
      });
      await db
        .insert(schema.githubRepos)
        .values({ id: repoId, installationId: installId, fullName: `acme-${run}/shop` });
    });

    after(async () => {
      await app?.close();
      await (db as unknown as { $client?: { end(): Promise<void> } })?.$client?.end();
      const { redis } = await import("./redis");
      redis.disconnect();
    });

    it("saved; only the username and Client ID reach the screen", async () => {
      assert.equal(
        (await put(owner, "basic-auth", { username: "pre:view", password: "x" })).statusCode,
        400,
      );
      assert.equal(
        (await put(owner, "basic-auth", { username: "preview", password: "open-sesame" }))
          .statusCode,
        200,
      );
      assert.equal(
        (await put(owner, "cloudflare", { clientId: "abc", clientSecret: "short" })).statusCode,
        400,
      );
      assert.equal(
        (
          await put(owner, "cloudflare", {
            clientId: "abc123def.access",
            clientSecret: "cf-secret-0123456789abcdef",
          })
        ).statusCode,
        200,
      );
      const view = await app.inject({
        method: "GET",
        url: `/me/projects/${repoId}/access`,
        headers: as(member),
      });
      const body = view.json() as Record<string, unknown>;
      assert.deepEqual(body.basicAuth, { username: "preview" });
      assert.deepEqual(body.cloudflareAccess, { clientId: "abc123def.access" });
      assert.ok(!JSON.stringify(body).includes("open-sesame"));
      assert.ok(!JSON.stringify(body).includes("cf-secret"));

      // Encrypted in the database
      const [row] = await db
        .select()
        .from(schema.repoSettings)
        .where(eq(schema.repoSettings.repoId, repoId));
      assert.ok(row!.basicAuthPassEnc && !row!.basicAuthPassEnc.includes("open-sesame"));
    });

    it("members can't change it", async () => {
      assert.equal(
        (await put(member, "basic-auth", { username: "x", password: "y" })).statusCode,
        403,
      );
    });

    it("Discord and Teams webhooks: only their own addresses; encrypted; test message; deleted", async () => {
      const discord =
        "https://discord.com/api/webhooks/123456789012345678/abcdefghijklmnopqrstuvwxyz_-WXYZ";
      assert.equal(
        (await put(owner, "chat/discord", { url: "https://evil.test/x" })).statusCode,
        400,
      );
      assert.equal((await put(owner, "chat/slack", { url: discord })).statusCode, 404);
      assert.equal((await put(member, "chat/discord", { url: discord })).statusCode, 403);
      assert.equal((await put(owner, "chat/discord", { url: discord })).statusCode, 200);
      const view = await app.inject({
        method: "GET",
        url: `/me/projects/${repoId}/access`,
        headers: as(member),
      });
      assert.deepEqual(view.json().discord, { last4: "WXYZ" });
      assert.equal(view.json().teams, null);
      assert.ok(!view.body.includes("abcdefghijklmnop"));

      const realFetch = globalThis.fetch;
      const sent: { url: string; body: Record<string, unknown> }[] = [];
      globalThis.fetch = (async (url: string, init: RequestInit) => {
        sent.push({ url, body: JSON.parse(String(init.body)) });
        return new Response(null, { status: 204 });
      }) as unknown as typeof fetch;
      try {
        const t = await app.inject({
          method: "POST",
          url: `/me/projects/${repoId}/access/chat/discord/test`,
          headers: as(owner),
          payload: {},
        });
        assert.equal(t.statusCode, 200);
      } finally {
        globalThis.fetch = realFetch;
      }
      assert.equal(sent[0]!.url, discord);
      assert.match(String(sent[0]!.body.content), /Detectline is connected/);

      const del = await app.inject({
        method: "DELETE",
        url: `/me/projects/${repoId}/access/chat/discord`,
        headers: as(owner),
      });
      assert.equal(del.statusCode, 200);
      const [row] = await db
        .select()
        .from(schema.repoSettings)
        .where(eq(schema.repoSettings.repoId, repoId));
      assert.equal(row!.discordWebhookEnc, null);
    });

    it("goes to the worker decrypted; not after deletion", async () => {
      const { loadRunAccess } = await import("./routes/access");
      const [r] = await db
        .insert(schema.runs)
        .values({
          teamId,
          repoId,
          repoFullName: `acme-${run}/shop`,
          flowName: "pr",
          instructions: "Test.",
          baseUrl: "https://pr-1.shop.test",
          status: "queued",
        })
        .returning({ id: schema.runs.id });
      const log = { warn: () => {} };
      const access = await loadRunAccess(r!.id, log);
      assert.deepEqual(access?.basicAuth, { username: "preview", password: "open-sesame" });
      assert.deepEqual(access?.cloudflareAccess, {
        clientId: "abc123def.access",
        clientSecret: "cf-secret-0123456789abcdef",
      });

      for (const path of ["basic-auth", "cloudflare"]) {
        const res = await app.inject({
          method: "DELETE",
          url: `/me/projects/${repoId}/access/${path}`,
          headers: as(owner),
        });
        assert.equal(res.statusCode, 200);
      }
      const after = await loadRunAccess(r!.id, log);
      assert.equal(after?.basicAuth, undefined);
      assert.equal(after?.cloudflareAccess, undefined);
    });
  },
);
