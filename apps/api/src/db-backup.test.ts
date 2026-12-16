import assert from "node:assert/strict";
import { after, describe, it } from "node:test";

// db-backup reads env: placeholder values for the test (no database or R2 connection)
for (const [k, v] of Object.entries({
  DATABASE_URL: "postgres://localhost:5432/unused",
  REDIS_URL: "redis://localhost:6379",
  INTERNAL_API_TOKEN: "test",
  BETTER_AUTH_SECRET: "x".repeat(32),
}))
  process.env[k] ??= v;
const { backupDue, backupKey, pgDumpArgs } = await import("./db-backup");
const { redis } = await import("./redis");
after(() => redis.disconnect());

describe("database backup", () => {
  it("the key sorts by date and the file name is safe", () => {
    assert.equal(
      backupKey(new Date("2026-11-22T00:00:05.123Z")),
      "backups/db/db-2026-11-22T00-00-05Z.dump",
    );
  });

  it("pg_dump: the password is in an environment variable, not on the command line", () => {
    const { args, env } = pgDumpArgs(
      "postgres://detectline:s%40cret@postgres:5432/detectline?sslmode=require",
      "/tmp/x.dump",
    );
    assert.ok(args.includes("--host=postgres"));
    assert.ok(args.includes("--username=detectline"));
    assert.ok(args.includes("--dbname=detectline"));
    assert.ok(args.includes("--format=custom"));
    assert.ok(!args.join(" ").includes("s@cret"));
    assert.deepEqual(env, { PGPASSWORD: "s@cret", PGSSLMODE: "require" });
  });

  it("once a day at the configured hour; a missed day is made up right away", () => {
    const last = new Date("2026-11-22T00:04:00Z");
    assert.equal(backupDue(new Date("2026-11-22T12:00:00Z"), last, 0), false);
    assert.equal(backupDue(new Date("2026-11-23T00:05:00Z"), last, 0), true);
    assert.equal(backupDue(new Date("2026-11-22T23:30:00Z"), last, 23), true);
    assert.equal(backupDue(new Date("2026-11-23T02:00:00Z"), last, 0), true);
    assert.equal(backupDue(new Date(), null, 0), true);
  });
});
