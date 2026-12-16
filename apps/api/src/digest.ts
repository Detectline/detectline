/**
 * Monthly summary email: on the 1st of each month (after 09:00 Istanbul time) the team's owner gets
 * last month's summary: pull requests tested, runs, problems found and spending.
 * Not sent if there were no tests last month. The owner can turn it off on the Team page
 * (teams.monthly_digest).
 *
 * Checked hourly; each team gets it at most once a month (a month key in Redis). If sending fails
 * the key is deleted and it's retried an hour later.
 */
import type { FastifyBaseLogger } from "fastify";
import { and, count, countDistinct, desc, eq, gte, isNotNull, lt, sql, sum } from "drizzle-orm";
import { user } from "./db/auth-schema";
import { db } from "./db/client";
import { runs, teamMembers, teams } from "./db/schema";
import { env } from "./env";
import { sendDigestEmail } from "./mailer";
import { redis } from "./redis";
import { monthStart } from "./teams/spend-limits";

const HOUR_MS = 3_600_000;
/** Sent after this hour Istanbul time on the 1st. */
const SEND_HOUR_ISTANBUL = 9;
/** A summary that couldn't be sent within this time is dropped (old month). */
const SEND_WINDOW_MS = 3 * 24 * HOUR_MS;

export interface DigestPeriod {
  from: Date;
  to: Date;
  /** "October 2026" */
  label: string;
  /** "2026-10" (key that prevents resending) */
  key: string;
}

/** The previous calendar month (Istanbul time). */
export function previousMonth(now: Date): DigestPeriod {
  const to = monthStart(now);
  const from = monthStart(new Date(to.getTime() - 1));
  // A moment mid-month, so the name and key aren't affected by time zone shifts
  const mid = new Date(from.getTime() + 15 * 24 * HOUR_MS);
  const label = new Intl.DateTimeFormat("en-US", {
    month: "long",
    year: "numeric",
    timeZone: "Europe/Istanbul",
  }).format(mid);
  const key = new Intl.DateTimeFormat("en-CA", {
    year: "numeric",
    month: "2-digit",
    timeZone: "Europe/Istanbul",
  })
    .format(mid)
    .slice(0, 7);
  return { from, to, label, key };
}

/** Whether it's time to send summaries: the three days after 09:00 on the 1st. */
export function digestDue(now: Date): boolean {
  const start = monthStart(now).getTime() + SEND_HOUR_ISTANBUL * HOUR_MS;
  return now.getTime() >= start && now.getTime() < start + SEND_WINDOW_MS;
}

export interface Digest {
  runs: number;
  passed: number;
  failed: number;
  pullRequests: number;
  apiCostUsd: number;
  topRepos: { repo: string; runs: number }[];
}

export async function buildDigest(teamId: string, period: DigestPeriod): Promise<Digest> {
  const inPeriod = and(
    eq(runs.teamId, teamId),
    gte(runs.createdAt, period.from),
    lt(runs.createdAt, period.to),
  );
  const [totals] = await db
    .select({
      runs: count(),
      passed: sql<number>`count(*) filter (where ${runs.status} = 'passed')::int`,
      failed: sql<number>`count(*) filter (where ${runs.status} = 'failed')::int`,
      pullRequests: countDistinct(
        sql`case when ${runs.prNumber} is not null then ${runs.repoFullName} || '#' || ${runs.prNumber} end`,
      ),
      apiCost: sum(runs.costUsd),
    })
    .from(runs)
    .where(inPeriod);
  const top = await db
    .select({ repo: runs.repoFullName, runs: count() })
    .from(runs)
    .where(and(inPeriod, isNotNull(runs.repoFullName)))
    .groupBy(runs.repoFullName)
    .orderBy(desc(count()))
    .limit(3);
  return {
    runs: totals?.runs ?? 0,
    passed: totals?.passed ?? 0,
    failed: totals?.failed ?? 0,
    pullRequests: Number(totals?.pullRequests ?? 0),
    apiCostUsd: Math.round(Number(totals?.apiCost ?? 0) * 100) / 100,
    topRepos: top.map((t) => ({ repo: t.repo!, runs: t.runs })),
  };
}

const usd = (n: number) => `$${n.toFixed(2)}`;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The email's subject and plain text (English). */
export function digestText(
  teamName: string,
  period: DigestPeriod,
  d: Digest,
): { subject: string; text: string } {
  const lines = [
    `Here's what Detectline did for ${teamName} in ${period.label}.`,
    "",
    `Pull requests tested: ${d.pullRequests}`,
    `Test runs: ${d.runs} (${d.passed} passed, ${d.failed} found problems)`,
    `Anthropic API cost: ${usd(d.apiCostUsd)}`,
  ];
  if (d.topRepos.length) {
    lines.push("", "Most tested:");
    for (const r of d.topRepos) lines.push(`- ${r.repo}: ${plural(r.runs, "run")}`);
  }
  if (d.failed > 0) {
    lines.push(
      "",
      `${plural(d.failed, "run")} caught problems before they were merged. See them at ${env.webOrigin}/dashboard/runs`,
    );
  }
  lines.push(
    "",
    `Dashboard: ${env.webOrigin}/dashboard`,
    "",
    `You get this email as the owner of ${teamName}. Turn it off on the Team page: ${env.webOrigin}/dashboard/team`,
  );
  return {
    subject: `Your Detectline summary for ${period.label}`,
    text: lines.join("\n"),
  };
}

/** Teams with the summary on and their owners' emails. */
async function recipients() {
  return db
    .select({ teamId: teams.id, name: teams.name, email: user.email })
    .from(teams)
    .innerJoin(teamMembers, and(eq(teamMembers.teamId, teams.id), eq(teamMembers.role, "owner")))
    .innerJoin(user, eq(user.id, teamMembers.userId))
    .where(eq(teams.monthlyDigest, true));
}

/**
 * Sends last month's summaries (does nothing if it isn't time). Returns how many were sent.
 * `send` is replaced in tests.
 */
export async function sendMonthlyDigests(
  now = new Date(),
  send: (to: string, subject: string, text: string) => Promise<void> = sendDigestEmail,
  log?: Pick<FastifyBaseLogger, "error" | "info">,
): Promise<number> {
  if (!digestDue(now)) return 0;
  const period = previousMonth(now);
  let sent = 0;
  for (const r of await recipients()) {
    const key = `digest:${r.teamId}:${period.key}`;
    try {
      const d = await buildDigest(r.teamId, period);
      if (d.runs === 0) continue;
      if ((await redis.set(key, "1", "EX", 45 * 24 * 3600, "NX")) !== "OK") continue;
      const { subject, text } = digestText(r.name, period, d);
      try {
        await send(r.email, subject, text);
        sent += 1;
      } catch (err) {
        await redis.del(key);
        throw err;
      }
    } catch (err) {
      log?.error({ err, team: r.teamId }, "Couldn't send the monthly summary");
    }
  }
  if (sent) log?.info({ sent, month: period.key }, "Monthly summaries sent");
  return sent;
}

/** Hourly: last month's summaries if it's time. */
export function startDigestSchedule(log: FastifyBaseLogger): () => void {
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      await sendMonthlyDigests(new Date(), sendDigestEmail, log);
    } catch (err) {
      log.error({ err }, "Monthly summary scheduler error");
    } finally {
      busy = false;
    }
  };
  const first = setTimeout(tick, 60_000);
  const timer = setInterval(tick, HOUR_MS);
  timer.unref();
  first.unref();
  return () => {
    clearTimeout(first);
    clearInterval(timer);
  };
}
