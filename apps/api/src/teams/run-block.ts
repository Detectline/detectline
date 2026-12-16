/**
 * Blocking a team's tests.
 *
 * An admin can pause a team's tests (admin panel, e.g. for abuse). In a blocked team no new test
 * starts by any path (PR approval, scheduled test, API/MCP, demo); running tests finish. The customer
 * sees a short explanation; unblock from the admin panel or with
 * `pnpm --filter @detectline/api exec tsx scripts/unblock-team.ts <team-id>`.
 */
import { and, eq, isNull } from "drizzle-orm";
import { db } from "../db/client";
import { teams } from "../db/schema";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export const RUNS_BLOCKED_TEXT =
  "Test runs are paused for this team. Our team will contact you shortly.";
export const RUNS_BLOCKED_TEXT_TR =
  "Maalesef şu an test çalıştıramazsınız. Ekibimiz en kısa sürede sizinle iletişime geçecek.";

export async function runsBlocked(teamId: string, tx: Tx | typeof db = db): Promise<boolean> {
  const [t] = await tx.select({ at: teams.runsBlockedAt }).from(teams).where(eq(teams.id, teamId));
  return Boolean(t?.at);
}

/** Blocks; false if already blocked (so the email goes out once). */
export async function blockRuns(teamId: string, reason: string): Promise<boolean> {
  const rows = await db
    .update(teams)
    .set({ runsBlockedAt: new Date(), runsBlockedReason: reason })
    .where(and(eq(teams.id, teamId), isNull(teams.runsBlockedAt)))
    .returning({ id: teams.id });
  return rows.length > 0;
}

export async function unblockRuns(teamId: string): Promise<boolean> {
  const rows = await db
    .update(teams)
    .set({ runsBlockedAt: null, runsBlockedReason: null, runsUnblockedAt: new Date() })
    .where(eq(teams.id, teamId))
    .returning({ id: teams.id });
  return rows.length > 0;
}
