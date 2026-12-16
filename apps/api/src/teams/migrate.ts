/**
 * Account migration (on every startup; running again changes nothing):
 *
 *   1. A team auto-created at sign-up becomes the personal account: the user's first team, with them
 *      as the only member, not created with "create a team" (no team.created in the audit log).
 *      Its projects and history stay; its name becomes the user's name. Teams where they invited
 *      others stay teams.
 *   2. Everyone still without a personal account gets an empty one.
 *   3. Installations and runs without a team (records from before teams) are assigned to the owner's
 *      personal account (or the first team they own).
 */
import { sql } from "drizzle-orm";
import { db } from "../db/client";
import { ensurePersonalAccount } from "./context";

/** The user's personal account, otherwise the first team they own (subquery). */
const ownerTeamOf = (userIdColumn: string) =>
  sql.raw(
    `(select tm.team_id from team_members tm join teams t on t.id = tm.team_id
      where tm.user_id = ${userIdColumn} and tm.role = 'owner'
      order by t.personal desc, tm.created_at limit 1)`,
  );

export async function migrateToTeams(): Promise<{
  converted: number;
  teams: number;
  installations: number;
  runs: number;
}> {
  const converted = await db.execute(
    sql`update teams t set personal = true, name = left(coalesce(nullif(trim(u.name), ''), split_part(u.email, '@', 1)), 80), updated_at = now()
        from "user" u
        where t.created_by = u.id
          and not t.personal
          and not exists (select 1 from teams p where p.created_by = u.id and p.personal)
          and t.id = (select t2.id from teams t2 where t2.created_by = u.id order by t2.created_at, t2.id limit 1)
          and not exists (select 1 from team_members m where m.team_id = t.id and m.user_id <> u.id)
          and exists (select 1 from team_members m where m.team_id = t.id and m.user_id = u.id and m.role = 'owner')
          and not exists (select 1 from team_audit_log a where a.team_id = t.id and a.action = 'team.created')`,
  );
  const lonely = await db.execute<{ id: string; name: string; email: string }>(
    sql`select u.id, u.name, u.email from "user" u
        where not exists (select 1 from teams p where p.created_by = u.id and p.personal)`,
  );
  for (const u of lonely.rows) await ensurePersonalAccount(u);

  const assign = async (table: string) => {
    const res = await db.execute(
      sql`update ${sql.raw(table)} set team_id = ${ownerTeamOf(`${table}.user_id`)}
          where team_id is null and user_id is not null`,
    );
    return res.rowCount ?? 0;
  };
  return {
    converted: converted.rowCount ?? 0,
    teams: lonely.rows.length,
    installations: await assign("github_installations"),
    runs: await assign("runs"),
  };
}

/** Runs the migration on startup; errors don't take the api down (requests still create their own team). */
export function startTeamMigration(log: {
  info: (obj: object, msg: string) => void;
  error: (obj: object, msg: string) => void;
}) {
  migrateToTeams()
    .then((r) => {
      if (r.converted || r.teams || r.installations || r.runs) log.info(r, "Migrated to teams");
    })
    .catch((err: unknown) => log.error({ err }, "Migration to teams failed"));
}
