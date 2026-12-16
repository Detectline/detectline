/**
 * MCP server (routes/mcp.ts) end to end: the official MCP client connects to a real HTTP server
 * (Streamable HTTP). It can't connect without a key; the tools list the team's projects, start tests
 * and read results. Skipped without a database.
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

describe("MCP server", { skip: !ready && "TEST_DATABASE_URL not ready" }, () => {
  let app: import("fastify").FastifyInstance;
  let db: typeof import("../db/client").db;
  let schema: typeof import("../db/schema");
  let eq: typeof import("drizzle-orm").eq;
  const tag = randomUUID().slice(0, 8);
  const installationId = 8_800_000 + Math.floor(Math.random() * 999_999);
  const repoId = 6_800_000 + Math.floor(Math.random() * 999_999);
  let teamId = "";
  const who: Record<string, { cookie: string; id: string }> = {};

  async function signUp(name: string) {
    const { auth } = await import("../auth");
    const { PRIVACY_POLICY_VERSION } = await import("@detectline/shared");
    const res = (await auth.api.signUpEmail({
      body: {
        name,
        email: `${name}-${tag}@mcp.test`,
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
    await app.register((await import("./mcp")).mcpRoutes);
    await app.listen({ port: 0, host: "127.0.0.1" });
    await app.ready();
    who.owner = await signUp("owner");
    who.member = await signUp("member");
    const [t] = await db
      .insert(schema.teams)
      .values({ name: `MCP ${tag}` })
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

  let key = "";
  const url = () => {
    const a = app.server.address() as { port: number };
    return new URL(`http://127.0.0.1:${a.port}/mcp`);
  };

  async function connect(k: string) {
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { StreamableHTTPClientTransport } =
      await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(url(), {
        requestInit: { headers: { authorization: `Bearer ${k}` } },
      }),
    );
    return client;
  }
  const textOf = (r: unknown) =>
    ((r as { content: { type: string; text: string }[] }).content[0]?.text ?? "") as string;

  it("can't connect without a key; GET 405", async () => {
    await assert.rejects(connect("dl_" + "z".repeat(43)));
    const res = await fetch(url(), { method: "GET" });
    assert.equal(res.status, 405);
  });

  it("tools: projects, starting a test, result", async () => {
    const { generateKey } = await import("../api-keys");
    const g = generateKey();
    await db
      .insert(schema.apiKeys)
      .values({ teamId, name: "Claude Code", prefix: g.prefix, hash: g.hash });
    key = g.key;
    const client = await connect(key);
    try {
      const tools = (await client.listTools()).tools.map((t) => t.name).sort();
      assert.deepEqual(tools, ["get_test_result", "list_projects", "run_test"]);

      assert.equal(
        textOf(await client.callTool({ name: "list_projects", arguments: {} })),
        `acme/shop-${tag}`,
      );

      // No Anthropic key: a clear error
      const poor = await client.callTool({
        name: "run_test",
        arguments: { project: `acme/shop-${tag}`, url: "https://example.com/" },
      });
      assert.equal(poor.isError, true);
      assert.match(textOf(poor), /no Anthropic API key/);
      const missing = await client.callTool({
        name: "run_test",
        arguments: { project: "acme/nope", url: "https://example.com/" },
      });
      assert.match(textOf(missing), /No project named acme\/nope/);

      await db
        .update(schema.teams)
        .set({ anthropicKeyEnc: "test" })
        .where(eq(schema.teams.id, teamId));
      const started = await client.callTool({
        name: "run_test",
        arguments: {
          project: `acme/shop-${tag}`,
          url: "https://example.com/",
          instructions: "Open the cart and check the total.",
        },
      });
      assert.notEqual(started.isError, true, textOf(started));
      const runId = /Started test ([0-9a-f-]{36})/.exec(textOf(started))![1]!;
      const [run] = await db.select().from(schema.runs).where(eq(schema.runs.id, runId));
      assert.equal(run!.trigger, "api");
      assert.equal(run!.triggeredBy, "mcp: Claude Code");

      const pending = await client.callTool({
        name: "get_test_result",
        arguments: { run_id: runId, wait_seconds: 0 },
      });
      assert.match(textOf(pending), /is queued/);

      await db
        .update(schema.runs)
        .set({
          status: "failed",
          summary: "The total ignores the discount.",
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
        .where(eq(schema.runs.id, runId));
      const done = await client.callTool({
        name: "get_test_result",
        arguments: { run_id: runId, wait_seconds: 0 },
      });
      assert.match(textOf(done), /^FAILED: Detectline found problems\./);
      assert.match(textOf(done), /Summary: The total ignores the discount\./);
      assert.match(textOf(done), /- expected 90\.00, page shows 100\.00/);
      assert.equal((done.structuredContent as { status: string }).status, "failed");
    } finally {
      await client.close();
    }
  });
});
