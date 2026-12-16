/**
 * Account deletion and ownership transfer, end to end: a real Postgres (TEST_DATABASE_URL) and real
 * Better Auth sessions. Skipped when the database is missing or the schema isn't set up. Uses its
 * own addresses and doesn't empty the tables.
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
const PASSWORD = "password-123";

describe("account deletion (with a database)", { skip: !ready && "TEST_DATABASE_URL not ready" }, () => {
  let app: import("fastify").FastifyInstance;
  let db: typeof import("../db/client").db;
  let schema: typeof import("../db/schema");
  let authSchema: typeof import("../db/auth-schema");
  let eq: typeof import("drizzle-orm").eq;
  const run = randomUUID().slice(0, 8);
  type Who = { cookie: string; id: string; email: string; teamId: string };

  async function signUp(name: string): Promise<Who> {
    const email = `${name}-${run}@delete.test`;
    const { auth } = await import("../auth");
    const { PRIVACY_POLICY_VERSION } = await import("@detectline/shared");
    const res = (await auth.api.signUpEmail({
      body: { name, email, password: PASSWORD, privacyPolicyVersion: PRIVACY_POLICY_VERSION },
      asResponse: true,
    } as never)) as Response;
    assert.equal(res.status, 200);
    const data = (await res.json()) as { user: { id: string } };
    const cookie = res.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");
    const me = await app.inject({ method: "GET", url: "/me/teams", headers: { cookie } });
    return {
      cookie,
      id: data.user.id,
      email,
      teamId: (me.json() as { active: { id: string } }).active.id,
    };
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

  const plan = async (who: Who) =>
    (
      await app.inject({
        method: "GET",
        url: "/me/account/deletion",
        headers: { cookie: who.cookie },
      })
    ).json() as {
      blockers: { teamId: string; reason: string }[];
      teamsToDelete: { id: string }[];
      hasPassword: boolean;
      twoFactor: "code" | "email" | null;
      reauth: "github" | null;
      reauthDone: boolean;
    };

  const del = (who: Who, body: object, headers: object = ORIGIN) =>
    app.inject({
      method: "POST",
      url: "/me/account/delete",
      headers: { cookie: who.cookie, ...headers },
      payload: body,
    });

  const userExists = async (id: string) =>
    (await db.select().from(authSchema.user).where(eq(authSchema.user.id, id))).length > 0;
  const teamExists = async (id: string) =>
    (await db.select().from(schema.teams).where(eq(schema.teams.id, id))).length > 0;

  /** Adds someone directly to the owner's team (the invitation flow is in teams.db.test.ts). */
  const addMember = (teamId: string, who: Who, role: "member" | "moderator" = "member") =>
    db.insert(schema.teamMembers).values({ teamId, userId: who.id, role });

  before(async () => {
    ({ db } = await import("../db/client"));
    schema = await import("../db/schema");
    authSchema = await import("../db/auth-schema");
    ({ eq } = await import("drizzle-orm"));
    const Fastify = (await import("fastify")).default;
    const { ZodError } = await import("zod");
    app = Fastify();
    app.setErrorHandler((err, _req, reply) => {
      if (err instanceof ZodError) return reply.code(400).send({ error: "validation" });
      return reply.code((err as { statusCode?: number }).statusCode ?? 500).send({ error: "x" });
    });
    await app.register((await import("../routes/teams")).teamRoutes);
    await app.register((await import("../routes/account-deletion")).accountDeletionRoutes);
    await app.ready();
  });

  after(async () => {
    await app?.close();
    await (db as unknown as { $client?: { end(): Promise<void> } })?.$client?.end();
    const { redis } = await import("../redis");
    redis.disconnect();
    await (await import("../queue")).closeQueue();
  });

  it("ownership transfer: an owner with 2FA enters a code; a team requiring 2FA can't go to a member without it", async () => {
    const { symmetricEncrypt } = await import("better-auth/crypto");
    const { env } = await import("../env");
    const { totpCode } = await import("./totp");
    const owner = await signUpWithTeam("tfa-owner");
    const member = await signUp("tfa-member");
    await addMember(owner.teamId, member);
    // As Better Auth writes it: encrypted secret + 2FA on
    const enable = async (who: Who, raw: string) => {
      await db.insert(authSchema.twoFactor).values({
        id: randomUUID(),
        userId: who.id,
        secret: await symmetricEncrypt({ key: env.authSecret, data: raw }),
        backupCodes: await symmetricEncrypt({ key: env.authSecret, data: "[]" }),
        verified: true,
      });
      await db
        .update(authSchema.user)
        .set({ twoFactorEnabled: true })
        .where(eq(authSchema.user.id, who.id));
    };
    const SECRET = "owner-totp-secret-123";
    await enable(owner, SECRET);
    const headers = { cookie: `${owner.cookie}; dl_team=${owner.teamId}`, ...ORIGIN };
    const transfer = (body: object) =>
      app.inject({
        method: "POST",
        url: "/me/team/transfer",
        headers,
        payload: { userId: member.id, ...body },
      });
    const members = await app.inject({
      method: "GET",
      url: "/me/team/members",
      headers: { cookie: headers.cookie },
    });
    assert.equal((members.json() as { me: { confirmWith: string } }).me.confirmWith, "code");

    // The password isn't enough, a code is required; a wrong or old code doesn't pass
    assert.equal((await transfer({ password: PASSWORD })).json().error, "two_factor_code_required");
    assert.equal((await transfer({ code: "000000" })).json().error, "wrong_code");
    const key = Buffer.from(SECRET, "utf8");
    const old = totpCode(key, Date.now() - 5 * 60_000);
    assert.equal((await transfer({ code: old })).json().error, "wrong_code");

    // The team requires 2FA and the member has none: not transferred even with the right code
    await db
      .update(schema.teams)
      .set({ requireTwoFactor: true })
      .where(eq(schema.teams.id, owner.teamId));
    const blocked = await transfer({ code: totpCode(key) });
    assert.equal(blocked.statusCode, 409);
    assert.equal(blocked.json().error, "target_needs_two_factor");

    await enable(member, "member-totp-secret-456");
    const ok = await transfer({ code: totpCode(key) });
    assert.equal(ok.statusCode, 200);
    const roles = await db
      .select({ userId: schema.teamMembers.userId, role: schema.teamMembers.role })
      .from(schema.teamMembers)
      .where(eq(schema.teamMembers.teamId, owner.teamId));
    assert.deepEqual(Object.fromEntries(roles.map((r) => [r.userId, r.role])), {
      [owner.id]: "moderator",
      [member.id]: "owner",
    });
  });

  it("account with an empty team: with correct confirmations the account and team are deleted, the session drops", async () => {
    const alice = await signUp("alice");
    const p = await plan(alice);
    assert.equal(p.hasPassword, true);
    assert.equal(p.twoFactor, null);
    assert.deepEqual(p.blockers, []);
    assert.deepEqual(
      p.teamsToDelete.map((t) => t.id),
      [alice.teamId],
    );

    assert.equal(
      (await del(alice, { confirmEmail: alice.email, password: PASSWORD }, {})).statusCode,
      403,
    );
    assert.equal(
      (await del(alice, { confirmEmail: "other@x.test", password: PASSWORD })).json().error,
      "email_mismatch",
    );
    assert.equal(
      (await del(alice, { confirmEmail: alice.email })).json().error,
      "password_required",
    );
    assert.equal(
      (await del(alice, { confirmEmail: alice.email, password: "wrong-pass-1" })).json().error,
      "wrong_password",
    );
    assert.ok(await userExists(alice.id));

    const ok = await del(alice, { confirmEmail: alice.email.toUpperCase(), password: PASSWORD });
    assert.equal(ok.statusCode, 200);
    assert.equal(await userExists(alice.id), false);
    assert.equal(await teamExists(alice.teamId), false);
    const after = await app.inject({
      method: "GET",
      url: "/me/account/deletion",
      headers: { cookie: alice.cookie },
    });
    assert.equal(after.statusCode, 401);
  });

  it("with 2FA on, every deletion needs a code in addition to the password", async () => {
    const { symmetricEncrypt } = await import("better-auth/crypto");
    const { env } = await import("../env");
    const { totpCode } = await import("./totp");
    const bob = await signUp("tfa-delete");
    const SECRET = "delete-totp-secret-789";
    await db.insert(authSchema.twoFactor).values({
      id: randomUUID(),
      userId: bob.id,
      secret: await symmetricEncrypt({ key: env.authSecret, data: SECRET }),
      backupCodes: await symmetricEncrypt({ key: env.authSecret, data: "[]" }),
      verified: true,
    });
    await db
      .update(authSchema.user)
      .set({ twoFactorEnabled: true })
      .where(eq(authSchema.user.id, bob.id));
    assert.equal((await plan(bob)).twoFactor, "code");

    const body = { confirmEmail: bob.email, password: PASSWORD };
    // Right password but no or wrong code: not deleted
    assert.equal((await del(bob, body)).json().error, "two_factor_code_required");
    assert.equal((await del(bob, { ...body, code: "000000" })).json().error, "wrong_code");
    // Right code but wrong password: still not deleted (both are required)
    const key = Buffer.from(SECRET, "utf8");
    assert.equal(
      (await del(bob, { ...body, password: "wrong-pass-1", code: totpCode(key) })).json().error,
      "wrong_password",
    );
    assert.ok(await userExists(bob.id));

    const ok = await del(bob, { ...body, code: totpCode(key) });
    assert.equal(ok.statusCode, 200);
    assert.equal(await userExists(bob.id), false);
  });

  it("account without password or 2FA (GitHub sign-in): requires signing in to GitHub again", async () => {
    const gh = await signUp("gh-only");
    // Swap the password account for a GitHub account: like someone who only signs in with GitHub
    await db.delete(authSchema.account).where(eq(authSchema.account.userId, gh.id));
    await db.insert(authSchema.account).values({
      id: randomUUID(),
      userId: gh.id,
      providerId: "github",
      accountId: String(Math.floor(Math.random() * 1e9)),
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    // The session was just opened: counts as a fresh GitHub sign-in
    let p = await plan(gh);
    assert.equal(p.hasPassword, false);
    assert.equal(p.reauth, "github");
    assert.equal(p.reauthDone, true);

    // The session is old: email isn't enough, signing in to GitHub again is required
    await db
      .update(authSchema.session)
      .set({ createdAt: new Date(Date.now() - 10 * 60_000) })
      .where(eq(authSchema.session.userId, gh.id));
    p = await plan(gh);
    assert.equal(p.reauthDone, false);
    assert.equal((await del(gh, { confirmEmail: gh.email })).json().error, "reauth_required");
    assert.ok(await userExists(gh.id));

    // Signed in to GitHub again (new session)
    await db
      .update(authSchema.session)
      .set({ createdAt: new Date() })
      .where(eq(authSchema.session.userId, gh.id));
    const ok = await del(gh, { confirmEmail: gh.email });
    assert.equal(ok.statusCode, 200);
    assert.equal(await userExists(gh.id), false);
  });

  it("the owner of a team with other members must transfer first; the team stays after the transfer", async () => {
    const owner = await signUpWithTeam("owner");
    const member = await signUp("member");
    await addMember(owner.teamId, member);
    const [runRow] = await db
      .insert(schema.runs)
      .values({
        teamId: owner.teamId,
        userId: owner.id,
        flowName: "cart",
        instructions: "Check the cart.",
        baseUrl: "https://shop.test",
        status: "passed",
      })
      .returning({ id: schema.runs.id });

    const p = await plan(owner);
    assert.deepEqual(
      p.blockers.map((b) => [b.teamId, b.reason]),
      [[owner.teamId, "has_members"]],
    );
    const blocked = await del(owner, { confirmEmail: owner.email, password: PASSWORD });
    assert.equal(blocked.statusCode, 409);
    assert.ok(await userExists(owner.id));

    // Transfer: only the owner does it, only to a team member
    const transfer = (who: Who, userId: string, password?: string) =>
      app.inject({
        method: "POST",
        url: "/me/team/transfer",
        headers: { cookie: `${who.cookie}; dl_team=${owner.teamId}`, ...ORIGIN },
        payload: { userId, ...(password !== undefined ? { password } : {}) },
      });
    assert.equal((await transfer(member, member.id)).statusCode, 403);
    const stranger = await signUp("stranger");
    assert.equal((await transfer(owner, stranger.id, PASSWORD)).statusCode, 404);
    // The password is asked (the owner has no 2FA)
    const noPw = await transfer(owner, member.id);
    assert.equal(noPw.statusCode, 400);
    assert.equal(noPw.json().error, "password_required");
    assert.equal(
      (await transfer(owner, member.id, "wrong-password")).json().error,
      "wrong_password",
    );
    assert.equal((await transfer(owner, member.id, PASSWORD)).statusCode, 200);

    const roles = await db
      .select({ userId: schema.teamMembers.userId, role: schema.teamMembers.role })
      .from(schema.teamMembers)
      .where(eq(schema.teamMembers.teamId, owner.teamId));
    assert.deepEqual(Object.fromEntries(roles.map((r) => [r.userId, r.role])), {
      [owner.id]: "moderator",
      [member.id]: "owner",
    });

    // The old owner can delete now: the team and its run stay, with an empty field in place of the person
    assert.equal(
      (await del(owner, { confirmEmail: owner.email, password: PASSWORD })).statusCode,
      200,
    );
    assert.equal(await teamExists(owner.teamId), true);
    const [r] = await db
      .select({ userId: schema.runs.userId, teamId: schema.runs.teamId })
      .from(schema.runs)
      .where(eq(schema.runs.id, runRow!.id));
    assert.deepEqual(r, { userId: null, teamId: owner.teamId });
  });

  it("not deleted while a single-member team has a GitHub installation", async () => {
    const carol = await signUp("carol");
    const installId = 900000 + Math.floor(Math.random() * 90000);
    await db.insert(schema.githubInstallations).values({
      id: installId,
      accountLogin: `carol-${run}`,
      accountType: "User",
      teamId: carol.teamId,
      userId: carol.id,
    });
    assert.deepEqual(
      (await plan(carol)).blockers.map((b) => b.reason),
      ["has_installations"],
    );
    await db.delete(schema.githubInstallations).where(eq(schema.githubInstallations.id, installId));
    assert.equal(
      (await del(carol, { confirmEmail: carol.email, password: PASSWORD })).statusCode,
      200,
    );
  });

  it("removed from teams they're a member of, the team stays", async () => {
    const host = await signUp("host");
    const guest = await signUp("guest");
    await addMember(host.teamId, guest, "moderator");
    assert.equal(
      (await del(guest, { confirmEmail: guest.email, password: PASSWORD })).statusCode,
      200,
    );
    const left = await db
      .select({ userId: schema.teamMembers.userId })
      .from(schema.teamMembers)
      .where(eq(schema.teamMembers.teamId, host.teamId));
    assert.deepEqual(
      left.map((m) => m.userId),
      [host.id],
    );
  });
});
