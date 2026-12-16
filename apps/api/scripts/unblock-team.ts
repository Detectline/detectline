/**
 * Unblocks a blocked team's tests (teams/run-block.ts). After talking to the team.
 *
 *   pnpm --filter @detectline/api exec tsx scripts/unblock-team.ts <team id>
 *   Prod: docker compose -f docker-compose.prod.yml run --rm api npx tsx scripts/unblock-team.ts <team id>
 *
 * The id is in the block email. Teams can also be unblocked from the admin panel.
 */
import { eq } from "drizzle-orm";
import { db } from "../src/db/client";
import { teams } from "../src/db/schema";
import { unblockRuns } from "../src/teams/run-block";

const teamId = process.argv[2];
if (!teamId || !/^[0-9a-f-]{36}$/i.test(teamId)) {
  console.error("Usage: unblock-team <team id>");
  process.exit(1);
}
const [t] = await db
  .select({ name: teams.name, at: teams.runsBlockedAt, reason: teams.runsBlockedReason })
  .from(teams)
  .where(eq(teams.id, teamId));
if (!t) {
  console.error(`Team not found: ${teamId}`);
  process.exit(1);
}
if (!t.at) {
  console.log(`${t.name}: tests are already unblocked.`);
  process.exit(0);
}
await unblockRuns(teamId);
console.log(
  `${t.name}: tests unblocked (blocked at: ${t.at.toISOString()}, reason: ${t.reason ?? "-"}).`,
);
process.exit(0);
