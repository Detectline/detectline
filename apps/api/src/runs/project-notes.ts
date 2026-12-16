/**
 * Project notes: what Detectline knows about a repository (project_notes table).
 *
 * Why it's designed this way:
 * - The agent can leave facts and flow suggestions only from tests that finished WITHOUT problems.
 *   The site's written business rules (rule: "TEST10 gives 10% off") are page text, so they're
 *   taken from tests that found problems too.
 *   Behavior seen in a test that found a problem may be the problem itself; if we saved it as "the
 *   site's normal" we'd miss the same problem on later PRs. Payment providers are observational
 *   (which test card was used), so they're taken from tests that found problems too.
 * - A note the agent learns starts "pending" and is given only to later tests of the same PR.
 *   When the PR merges it becomes "active" and goes to every test in the repository; if it closes
 *   without merging it's deleted. So a feature from a PR that never merged isn't "known".
 * - Users can add, edit and delete notes from the dashboard. User notes are never deleted
 *   automatically and go to the agent first. A deleted note stays as "deleted"; the agent can't
 *   add the same note again.
 * - Each note records the PR and run it was learned in, and how many runs saw it again.
 */
import { getBugsForAgent, getFalseAlarmsForAgent } from "./bug-memory";
import { deleteStalePendingPages, getMapForAgent } from "./app-map";
import { and, asc, desc, eq, inArray, lt, ne, or, sql } from "drizzle-orm";
import type { DiscoveredProjectContext, ProjectContext } from "@detectline/shared";
import { db } from "../db/client";
import {
  githubInstallations,
  githubRepos,
  projectContexts,
  projectNotes,
  runs,
  type NoteEvidence,
  type ProjectNote,
} from "../db/schema";

export type NoteKind = "fact" | "rule" | "flow" | "provider";
export const NOTE_KINDS: NoteKind[] = ["fact", "rule", "flow", "provider"];

/** Maximum characters per note. */
export const MAX_LEN: Record<NoteKind, number> = { fact: 500, rule: 400, flow: 200, provider: 60 };
/** Maximum active agent notes per repository; extras are removed starting from the oldest seen. */
const AGENT_CAP: Record<NoteKind, number> = { fact: 30, rule: 20, flow: 20, provider: 10 };
/** Maximum pending notes that can pile up on a PR. */
const PENDING_CAP_PER_PR = 30;
/** Maximum notes a user can add. */
export const USER_CAP: Record<NoteKind, number> = { fact: 50, rule: 30, flow: 30, provider: 10 };
/** Maximum fact notes given to the agent (the worker also caps at 30). */
const NOTES_TO_AGENT = 30;
/** Pending notes of PRs that never resolve are deleted after this many days. */
const PENDING_TTL_DAYS = 30;

/** Collapses extra whitespace and limits the length. null if empty. */
export function cleanText(kind: NoteKind, raw: string): string | null {
  const t = raw.replace(/\s+/g, " ").trim().slice(0, MAX_LEN[kind]);
  return t || null;
}

/** Key for duplicate checks: lowercase, single spaces, no trailing period. */
export function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[.!]+$/, "");
}

// ---------------------------------------------------------------------------
// Agent side: read when a run starts, write when it finishes
// ---------------------------------------------------------------------------

/**
 * Project context for the agent when a run is queued: the repository's active notes and (if any)
 * pending notes learned in earlier tests of the same PR. User notes come first.
 */
export async function getProjectContext(
  repoId: number,
  prNumber?: number,
): Promise<ProjectContext | undefined> {
  const visible =
    prNumber === undefined
      ? eq(projectNotes.status, "active")
      : or(
          eq(projectNotes.status, "active"),
          and(
            eq(projectNotes.status, "pending"),
            sql`${prNumber} = any(${projectNotes.seenInPrs})`,
          ),
        );
  const rows = await db
    .select()
    .from(projectNotes)
    .where(
      and(
        eq(projectNotes.repoId, repoId),
        inArray(projectNotes.kind, ["fact", "rule", "provider"]),
        visible,
      ),
    )
    // User notes, then active ones, then this PR's; newest seen first within each group
    .orderBy(
      sql`case when ${projectNotes.source} = 'user' then 0 when ${projectNotes.status} = 'active' then 1 else 2 end`,
      desc(projectNotes.lastSeenAt),
    );

  const notes = rows
    .filter((r) => r.kind === "fact")
    .slice(0, NOTES_TO_AGENT)
    .map((r) => {
      // So the agent knows the source: where it was last seen (not for user notes)
      const seenOn = r.evidence.at(-1)?.url;
      const text = seenOn ? `${r.text} (seen on ${seenOn})` : r.text;
      return r.status === "pending" ? `(seen earlier in this pull request) ${text}` : text;
    });
  const rules = rows
    .filter((r) => r.kind === "rule")
    .slice(0, AGENT_CAP.rule)
    .map((r) => {
      const seenOn = r.evidence.at(-1)?.url;
      return seenOn ? `${r.text} (stated on ${seenOn})` : r.text;
    });
  const paymentProviders = rows
    .filter((r) => r.kind === "provider")
    .slice(0, AGENT_CAP.provider)
    .map((r) => r.text);
  const pages = await getMapForAgent(repoId, prNumber);
  const bugs = await getBugsForAgent(repoId);
  const falseAlarms = await getFalseAlarmsForAgent(repoId);
  if (
    !notes.length &&
    !rules.length &&
    !paymentProviders.length &&
    !pages.length &&
    !bugs.length &&
    !falseAlarms.length
  ) {
    return undefined;
  }

  const updatedAt = rows.reduce(
    (m, r) => (r.updatedAt > m ? r.updatedAt : m),
    rows[0]?.updatedAt ?? new Date(),
  );
  return {
    ...(notes.length ? { notes } : {}),
    ...(rules.length ? { rules } : {}),
    ...(paymentProviders.length ? { paymentProviders } : {}),
    ...(pages.length ? { pages } : {}),
    ...(bugs.length ? { knownBugs: bugs } : {}),
    ...(falseAlarms.length ? { falseAlarms } : {}),
    updatedAt: updatedAt.toISOString(),
  };
}

export interface SaveResult {
  saved: number;
  skipped: "not_github" | "not_passed" | null;
}

/**
 * Saves what the run learned. New notes go in as "pending" for that PR; when a known note is seen
 * again only its seen count and time are updated. Notes the user deleted don't come back.
 */
export async function saveDiscoveredContext(
  runId: string,
  status: "passed" | "failed",
  found: DiscoveredProjectContext,
): Promise<SaveResult> {
  const [run] = await db
    .select({ repoId: runs.repoId, prNumber: runs.prNumber })
    .from(runs)
    .where(eq(runs.id, runId));
  if (!run?.repoId || !run.prNumber) return { saved: 0, skipped: "not_github" };
  const { repoId, prNumber } = run;

  // From a test that found a problem only observational info (payment provider) is taken
  // Facts must be backed by a quote from the page (groundedFacts). Older workers don't send
  // quotes; in that case facts without quotes are accepted.
  const factItems: { kind: NoteKind; text: string; evidence?: NoteEvidence }[] =
    found.groundedFacts !== undefined
      ? found.groundedFacts.map((g) => ({
          kind: (g.kind === "rule" ? "rule" : "fact") as NoteKind,
          text: g.text,
          evidence: {
            quote: g.quote,
            url: g.url,
            step: g.step,
            runId,
            prNumber,
            at: new Date().toISOString(),
          },
        }))
      : found.facts.map((t) => ({ kind: "fact" as const, text: t }));
  const items: { kind: NoteKind; text: string; evidence?: NoteEvidence }[] = [
    // The site's written rules are page text, not behavior: taken from tests that found problems too
    ...(status === "passed" ? factItems : factItems.filter((f) => f.kind === "rule")),
    ...(status === "passed"
      ? (found.suggestedFlows ?? []).map((t) => ({ kind: "flow" as const, text: t }))
      : []),
    ...(found.paymentProviders ?? []).map((t) => ({ kind: "provider" as const, text: t })),
  ];

  const seen = new Set<string>();
  const rows: (typeof projectNotes.$inferInsert)[] = [];
  for (const it of items) {
    const text = cleanText(it.kind, it.text);
    if (!text) continue;
    const norm = normalize(text);
    if (seen.has(`${it.kind}:${norm}`)) continue;
    seen.add(`${it.kind}:${norm}`);
    rows.push({
      repoId,
      kind: it.kind,
      text,
      norm,
      status: "pending",
      source: "agent",
      prNumber,
      seenInPrs: [prNumber],
      sourceRunId: runId,
      evidence: it.evidence ? [it.evidence] : [],
    });
  }
  if (!rows.length) {
    return { saved: 0, skipped: status === "passed" ? null : "not_passed" };
  }

  await db.transaction(async (tx) => {
    // Runs writing to the same repository at the same time wait for each other
    await tx.execute(sql`select pg_advisory_xact_lock(${repoId}::bigint)`);
    await tx
      .insert(projectNotes)
      .values(rows)
      .onConflictDoUpdate({
        target: [projectNotes.repoId, projectNotes.kind, projectNotes.norm],
        set: {
          seenCount: sql`${projectNotes.seenCount} + 1`,
          lastSeenAt: sql`now()`,
          // Add the new source, keep the last 5
          evidence: sql`(
            select coalesce(jsonb_agg(e order by n), '[]'::jsonb) from (
              select e, n from jsonb_array_elements(${projectNotes.evidence} || excluded.evidence)
                with ordinality as t(e, n)
              order by n desc limit 5
            ) last5
          )`,
          // Add this PR to the PRs the note was seen on (at most 50)
          seenInPrs: sql`case
            when ${prNumber} = any(${projectNotes.seenInPrs}) then ${projectNotes.seenInPrs}
            when cardinality(${projectNotes.seenInPrs}) >= 50 then ${projectNotes.seenInPrs}
            else array_append(${projectNotes.seenInPrs}, ${prNumber}::integer) end`,
        },
        // A deleted note is left alone (the agent can't bring it back)
        setWhere: ne(projectNotes.status, "deleted"),
      });
    await trimPending(tx, repoId, prNumber);
  });
  return { saved: rows.length, skipped: null };
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Keeps a PR's pending notes within the per-kind cap (the oldest seen go). */
async function trimPending(tx: Tx | typeof db, repoId: number, prNumber: number) {
  await tx.execute(sql`
    delete from project_notes where id in (
      select id from (
        select id, row_number() over (partition by kind order by last_seen_at desc) as rn
        from project_notes
        where repo_id = ${repoId} and ${prNumber} = any(seen_in_prs)
          and status = 'pending' and source = 'agent'
      ) x where rn > ${PENDING_CAP_PER_PR}
    )`);
}

/** Keeps the agent's active notes within the per-kind cap. Doesn't touch user notes. */
async function trimActive(tx: Tx | typeof db, repoId: number) {
  await tx.execute(sql`
    delete from project_notes where id in (
      select id from (
        select id, kind, row_number() over (partition by kind order by last_seen_at desc) as rn
        from project_notes
        where repo_id = ${repoId} and status = 'active' and source = 'agent'
      ) x
      where (kind = 'fact' and rn > ${AGENT_CAP.fact})
         or (kind = 'rule' and rn > ${AGENT_CAP.rule})
         or (kind = 'flow' and rn > ${AGENT_CAP.flow})
         or (kind = 'provider' and rn > ${AGENT_CAP.provider})
    )`);
}

/** PR merged: the pending notes seen on it become valid for the whole repository. */
export async function promotePrNotes(repoId: number, prNumber: number): Promise<number> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${repoId}::bigint)`);
    const done = await tx
      .update(projectNotes)
      .set({ status: "active", updatedAt: new Date() })
      .where(
        and(
          eq(projectNotes.repoId, repoId),
          eq(projectNotes.status, "pending"),
          sql`${prNumber} = any(${projectNotes.seenInPrs})`,
        ),
      )
      .returning({ id: projectNotes.id });
    await trimActive(tx, repoId);
    return done.length;
  });
}

/**
 * PR closed without merging: it's removed from the PRs the pending notes were seen on; notes not
 * seen on another open PR are deleted.
 */
export async function dropPrNotes(repoId: number, prNumber: number): Promise<number> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${repoId}::bigint)`);
    await tx
      .update(projectNotes)
      .set({ seenInPrs: sql`array_remove(${projectNotes.seenInPrs}, ${prNumber}::integer)` })
      .where(
        and(
          eq(projectNotes.repoId, repoId),
          eq(projectNotes.status, "pending"),
          sql`${prNumber} = any(${projectNotes.seenInPrs})`,
        ),
      );
    const gone = await tx
      .delete(projectNotes)
      .where(
        and(
          eq(projectNotes.repoId, repoId),
          eq(projectNotes.status, "pending"),
          eq(projectNotes.source, "agent"),
          sql`cardinality(${projectNotes.seenInPrs}) = 0`,
        ),
      )
      .returning({ id: projectNotes.id });
    return gone.length;
  });
}

/** Deletes old pending notes of PRs whose close event was missed. */
export async function deleteStalePending(now = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - PENDING_TTL_DAYS * 24 * 60 * 60 * 1000);
  const gone = await db
    .delete(projectNotes)
    .where(and(eq(projectNotes.status, "pending"), lt(projectNotes.lastSeenAt, cutoff)))
    .returning({ id: projectNotes.id });
  return gone.length;
}

/**
 * One-time migration: copies old project_contexts rows into project_notes as active notes and
 * deletes the old row. The api calls it on every startup; it does nothing when there's nothing to move.
 */
export async function migrateLegacyContexts(): Promise<number> {
  const legacy = await db.select().from(projectContexts);
  let moved = 0;
  for (const row of legacy) {
    const items: { kind: NoteKind; text: string }[] = [
      ...row.notes.map((t) => ({ kind: "fact" as const, text: t })),
      ...row.suggestedFlows.map((t) => ({ kind: "flow" as const, text: t })),
      ...row.paymentProviders.map((t) => ({ kind: "provider" as const, text: t })),
    ];
    const values = items.flatMap((it) => {
      const text = cleanText(it.kind, it.text);
      return text
        ? [
            {
              repoId: row.repoId,
              kind: it.kind,
              text,
              norm: normalize(text),
              status: "active",
              source: "agent",
              sourceRunId: row.sourceRunId,
              seenInPrs: [] as number[],
            },
          ]
        : [];
    });
    await db.transaction(async (tx) => {
      if (values.length) await tx.insert(projectNotes).values(values).onConflictDoNothing();
      await tx.delete(projectContexts).where(eq(projectContexts.repoId, row.repoId));
    });
    moved += values.length;
  }
  return moved;
}

// ---------------------------------------------------------------------------
// Team side: the "Projects" page in the dashboard
// ---------------------------------------------------------------------------

/** Repositories in the team's GitHub installations, with note counts. */
export async function listTeamRepos(teamId: string) {
  const repos = await db
    .select({ id: githubRepos.id, fullName: githubRepos.fullName })
    .from(githubRepos)
    .innerJoin(githubInstallations, eq(githubInstallations.id, githubRepos.installationId))
    .where(eq(githubInstallations.teamId, teamId))
    .orderBy(asc(githubRepos.fullName));
  if (!repos.length) return [];

  const counts = await db
    .select({
      repoId: projectNotes.repoId,
      status: projectNotes.status,
      n: sql<number>`count(*)::int`,
      last: sql<Date | null>`max(${projectNotes.lastSeenAt})`,
    })
    .from(projectNotes)
    .where(
      and(
        inArray(
          projectNotes.repoId,
          repos.map((r) => r.id),
        ),
        ne(projectNotes.status, "deleted"),
      ),
    )
    .groupBy(projectNotes.repoId, projectNotes.status);

  return repos.map((r) => {
    const mine = counts.filter((c) => c.repoId === r.id);
    const last = mine.reduce<Date | null>((m, c) => {
      const d = c.last ? new Date(c.last) : null;
      return d && (!m || d > m) ? d : m;
    }, null);
    return {
      repoId: r.id,
      fullName: r.fullName,
      active: mine.find((c) => c.status === "active")?.n ?? 0,
      pending: mine.find((c) => c.status === "pending")?.n ?? 0,
      lastLearnedAt: last ? last.toISOString() : null,
    };
  });
}

/** Whether the repository is in one of this team's linked installations. null if not. */
export async function findTeamRepo(teamId: string, repoId: number) {
  const [repo] = await db
    .select({ id: githubRepos.id, fullName: githubRepos.fullName })
    .from(githubRepos)
    .innerJoin(githubInstallations, eq(githubInstallations.id, githubRepos.installationId))
    .where(and(eq(githubRepos.id, repoId), eq(githubInstallations.teamId, teamId)));
  return repo ?? null;
}

/** All of the repository's non-deleted notes. */
export async function listNotes(repoId: number): Promise<ProjectNote[]> {
  return db
    .select()
    .from(projectNotes)
    .where(and(eq(projectNotes.repoId, repoId), ne(projectNotes.status, "deleted")))
    .orderBy(
      sql`case when ${projectNotes.source} = 'user' then 0 else 1 end`,
      desc(projectNotes.lastSeenAt),
    );
}

export class NoteError extends Error {
  constructor(
    readonly code: "not_found" | "duplicate" | "limit" | "empty",
    readonly status: number,
  ) {
    super(code);
  }
}

/**
 * The user adds a note. If the same text exists as an agent note (pending or deleted included)
 * that row becomes the user's active note.
 */
export async function addUserNote(
  repoId: number,
  kind: NoteKind,
  raw: string,
): Promise<ProjectNote> {
  const text = cleanText(kind, raw);
  if (!text) throw new NoteError("empty", 400);
  const norm = normalize(text);

  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${repoId}::bigint)`);
    const [{ n }] = (await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(projectNotes)
      .where(
        and(
          eq(projectNotes.repoId, repoId),
          eq(projectNotes.kind, kind),
          eq(projectNotes.source, "user"),
          ne(projectNotes.status, "deleted"),
        ),
      )) as [{ n: number }];
    if (n >= USER_CAP[kind]) throw new NoteError("limit", 409);

    const [existing] = await tx
      .select()
      .from(projectNotes)
      .where(
        and(
          eq(projectNotes.repoId, repoId),
          eq(projectNotes.kind, kind),
          eq(projectNotes.norm, norm),
        ),
      );
    if (existing) {
      if (existing.source === "user" && existing.status === "active") {
        throw new NoteError("duplicate", 409);
      }
      const [row] = await tx
        .update(projectNotes)
        .set({
          text,
          status: "active",
          source: "user",
          updatedAt: new Date(),
          lastSeenAt: new Date(),
        })
        .where(eq(projectNotes.id, existing.id))
        .returning();
      return row!;
    }
    const [row] = await tx
      .insert(projectNotes)
      .values({ repoId, kind, text, norm, status: "active", source: "user" })
      .returning();
    return row!;
  });
}

/** The user edits a note. The edited note becomes the user's: active and never deleted automatically. */
export async function editNote(repoId: number, id: string, raw: string): Promise<ProjectNote> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${repoId}::bigint)`);
    const [note] = await tx
      .select()
      .from(projectNotes)
      .where(
        and(
          eq(projectNotes.id, id),
          eq(projectNotes.repoId, repoId),
          ne(projectNotes.status, "deleted"),
        ),
      );
    if (!note) throw new NoteError("not_found", 404);
    const kind = note.kind as NoteKind;
    const text = cleanText(kind, raw);
    if (!text) throw new NoteError("empty", 400);
    const norm = normalize(text);

    if (norm !== note.norm) {
      const [clash] = await tx
        .select()
        .from(projectNotes)
        .where(
          and(
            eq(projectNotes.repoId, repoId),
            eq(projectNotes.kind, kind),
            eq(projectNotes.norm, norm),
          ),
        );
      if (clash && clash.status !== "deleted") throw new NoteError("duplicate", 409);
      // Remove a deleted row with the same text, if any; the user is writing this text on purpose
      if (clash) await tx.delete(projectNotes).where(eq(projectNotes.id, clash.id));
    }

    const [row] = await tx
      .update(projectNotes)
      .set({ text, norm, status: "active", source: "user", updatedAt: new Date() })
      .where(eq(projectNotes.id, id))
      .returning();
    return row!;
  });
}

/** Makes a pending agent note repository-wide before the PR merges. */
export async function keepNote(repoId: number, id: string): Promise<ProjectNote> {
  const [row] = await db
    .update(projectNotes)
    .set({ status: "active", updatedAt: new Date() })
    .where(
      and(
        eq(projectNotes.id, id),
        eq(projectNotes.repoId, repoId),
        eq(projectNotes.status, "pending"),
      ),
    )
    .returning();
  if (!row) throw new NoteError("not_found", 404);
  await trimActive(db, repoId);
  return row;
}

/** Deletes a note. The row stays as "deleted" so the agent doesn't add the same note again. */
export async function deleteNote(repoId: number, id: string): Promise<void> {
  const [row] = await db
    .update(projectNotes)
    .set({ status: "deleted", updatedAt: new Date() })
    .where(
      and(
        eq(projectNotes.id, id),
        eq(projectNotes.repoId, repoId),
        ne(projectNotes.status, "deleted"),
      ),
    )
    .returning({ id: projectNotes.id });
  if (!row) throw new NoteError("not_found", 404);
}

/** Deletes every agent note seen on a PR (pending and active). Doesn't touch user notes. */
export async function deletePrNotes(repoId: number, prNumber: number): Promise<number> {
  const gone = await db
    .update(projectNotes)
    .set({ status: "deleted", updatedAt: new Date() })
    .where(
      and(
        eq(projectNotes.repoId, repoId),
        sql`${prNumber} = any(${projectNotes.seenInPrs})`,
        eq(projectNotes.source, "agent"),
        ne(projectNotes.status, "deleted"),
      ),
    )
    .returning({ id: projectNotes.id });
  return gone.length;
}

/**
 * On api startup migrates old notes, then hourly deletes old pending notes of PRs that never
 * resolved.
 */
export function startNoteMaintenance(log: {
  info: (o: object, m: string) => void;
  error: (o: object, m: string) => void;
}): () => void {
  migrateLegacyContexts()
    .then((n) => n && log.info({ notes: n }, "Moved old project notes to project_notes"))
    .catch((err: unknown) => log.error({ err }, "Couldn't move old project notes"));
  const tick = () =>
    Promise.all([deleteStalePending(), deleteStalePendingPages()])
      .then(([a, b]) => a + b)
      .then((n) => n && log.info({ deleted: n }, "Deleted old notes of unresolved PRs"))
      .catch((err: unknown) => log.error({ err }, "Project note cleanup failed"));
  const timer = setInterval(tick, 60 * 60 * 1000);
  timer.unref();
  void tick();
  return () => clearInterval(timer);
}
