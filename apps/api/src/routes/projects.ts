/**
 * The "Projects" page in the dashboard: viewing and editing project notes per repository.
 * Team members access repositories in the team's linked GitHub installations. Viewing and marking
 * "not a bug" are open to everyone; changing notes and the map belongs to owners and moderators (teams/roles.ts).
 *
 *   GET    /me/projects                              repositories and note counts
 *   GET    /me/projects/:repoId                      the repository's notes
 *   POST   /me/projects/:repoId/notes                add a note { kind, text }
 *   PATCH  /me/projects/:repoId/notes/:id            edit a note { text }
 *   POST   /me/projects/:repoId/notes/:id/keep       activate a pending note now
 *   DELETE /me/projects/:repoId/notes/:id            delete a note
 *   DELETE /me/projects/:repoId/prs/:pr/notes        delete agent notes learned on a PR
 *   DELETE /me/projects/:repoId/pages/:id            remove a page from the app map
 *   GET    /me/projects/:repoId/coverage             coverage: how often pages are tested
 *   POST   /me/projects/:repoId/bugs/:id/dismiss     mark a problem as a false alarm
 *   POST   /me/projects/:repoId/bugs/:id/reopen      undo the false-alarm mark
 *
 * Rules and the note lifecycle: runs/project-notes.ts
 */
import { projectFlaky } from "../runs/flaky";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { requireTeam, requireTeamPermission } from "../teams/context";
import {
  MAX_LEN,
  NOTE_KINDS,
  NoteError,
  addUserNote,
  deleteNote,
  deletePrNotes,
  editNote,
  findTeamRepo,
  keepNote,
  listNotes,
  listTeamRepos,
  type NoteKind,
} from "../runs/project-notes";
import { deletePage, listPages } from "../runs/app-map";
import { listBugs, setBugStatus } from "../runs/bug-memory";
import { coverageOf } from "../runs/coverage";
import type { ProjectNote } from "../db/schema";

const RepoParams = z.object({ repoId: z.coerce.number().int().positive() });
const NoteParams = RepoParams.extend({ id: z.string().uuid() });
const PrParams = RepoParams.extend({ pr: z.coerce.number().int().positive() });
const AddBody = z.object({
  kind: z.enum(NOTE_KINDS as [NoteKind, ...NoteKind[]]),
  text: z.string().min(1).max(MAX_LEN.fact),
});
const EditBody = z.object({ text: z.string().min(1).max(MAX_LEN.fact) });

/** Converts a note to the shape sent to the dashboard. */
function view(n: ProjectNote) {
  return {
    id: n.id,
    kind: n.kind,
    text: n.text,
    status: n.status,
    source: n.source,
    prNumber: n.prNumber,
    seenInPrs: n.seenInPrs,
    sourceRunId: n.sourceRunId,
    seenCount: n.seenCount,
    evidence: n.evidence,
    createdAt: n.createdAt.toISOString(),
    lastSeenAt: n.lastSeenAt.toISOString(),
  };
}

export type NoteView = ReturnType<typeof view>;

/** Is the repository in the request this team's? If not, sends 404 and returns null. */
async function ownRepo(req: FastifyRequest, reply: FastifyReply, repoId: number) {
  const repo = await findTeamRepo(req.team!.id, repoId);
  if (!repo) {
    await reply.code(404).send({ error: "not_found" });
    return null;
  }
  return repo;
}

function sendNoteError(reply: FastifyReply, err: unknown) {
  if (err instanceof NoteError) return reply.code(err.status).send({ error: err.code });
  throw err;
}

export async function projectRoutes(app: FastifyInstance) {
  app.get("/me/projects", { preHandler: requireTeam }, async (req) => ({
    repos: await listTeamRepos(req.team!.id),
  }));

  app.get("/me/projects/:repoId", { preHandler: requireTeam }, async (req, reply) => {
    const p = RepoParams.safeParse(req.params);
    if (!p.success) return reply.code(404).send({ error: "not_found" });
    const repo = await ownRepo(req, reply, p.data.repoId);
    if (!repo) return;
    const [notes, pages, bugs, flaky] = await Promise.all([
      listNotes(repo.id),
      listPages(repo.id),
      listBugs(repo.id),
      projectFlaky(repo.id),
    ]);
    return {
      repo: { id: repo.id, fullName: repo.fullName },
      notes: notes.map(view),
      pages: pages.map((pg) => ({
        id: pg.id,
        path: pg.path,
        title: pg.title,
        buttons: pg.buttons,
        fields: pg.fields,
        status: pg.status,
        prNumber: pg.prNumber,
        seenCount: pg.seenCount,
        lastSeenAt: pg.lastSeenAt.toISOString(),
        lastRunId: pg.lastRunId,
      })),
      // Checks that both passed and failed in the last 30 days (runs/flaky.ts)
      flaky,
      bugs: bugs.map((b) => ({
        id: b.id,
        check: b.check,
        target: b.target,
        page: b.page,
        description: b.description,
        status: b.status,
        prNumber: b.prNumber,
        regressions: b.regressions,
        occurrences: b.occurrences,
        firstRunId: b.firstRunId,
        lastRunId: b.lastRunId,
        fixedAt: b.fixedAt?.toISOString() ?? null,
        lastSeenAt: b.lastSeenAt.toISOString(),
        // Trust in the false-alarm mark (runs/dismissals.ts)
        lastReproduced: b.lastReproduced,
        dismissedAt: b.dismissedAt?.toISOString() ?? null,
        dismissedDespiteRepro: b.dismissedDespiteRepro,
        dismissalOverturned: b.dismissalOverturned,
        failedAfterDismissal: b.failedAfterDismissal,
      })),
    };
  });

  app.post(
    "/me/projects/:repoId/notes",
    { preHandler: requireTeamPermission("project.settings") },
    async (req, reply) => {
      const p = RepoParams.safeParse(req.params);
      const b = AddBody.safeParse(req.body);
      if (!p.success) return reply.code(404).send({ error: "not_found" });
      if (!b.success) return reply.code(400).send({ error: "invalid", issues: b.error.issues });
      const repo = await ownRepo(req, reply, p.data.repoId);
      if (!repo) return;
      try {
        return reply
          .code(201)
          .send({ note: view(await addUserNote(repo.id, b.data.kind, b.data.text)) });
      } catch (err) {
        return sendNoteError(reply, err);
      }
    },
  );

  app.patch(
    "/me/projects/:repoId/notes/:id",
    { preHandler: requireTeamPermission("project.settings") },
    async (req, reply) => {
      const p = NoteParams.safeParse(req.params);
      const b = EditBody.safeParse(req.body);
      if (!p.success) return reply.code(404).send({ error: "not_found" });
      if (!b.success) return reply.code(400).send({ error: "invalid", issues: b.error.issues });
      const repo = await ownRepo(req, reply, p.data.repoId);
      if (!repo) return;
      try {
        return { note: view(await editNote(repo.id, p.data.id, b.data.text)) };
      } catch (err) {
        return sendNoteError(reply, err);
      }
    },
  );

  app.post(
    "/me/projects/:repoId/notes/:id/keep",
    { preHandler: requireTeamPermission("project.settings") },
    async (req, reply) => {
      const p = NoteParams.safeParse(req.params);
      if (!p.success) return reply.code(404).send({ error: "not_found" });
      const repo = await ownRepo(req, reply, p.data.repoId);
      if (!repo) return;
      try {
        return { note: view(await keepNote(repo.id, p.data.id)) };
      } catch (err) {
        return sendNoteError(reply, err);
      }
    },
  );

  app.delete(
    "/me/projects/:repoId/notes/:id",
    { preHandler: requireTeamPermission("project.settings") },
    async (req, reply) => {
      const p = NoteParams.safeParse(req.params);
      if (!p.success) return reply.code(404).send({ error: "not_found" });
      const repo = await ownRepo(req, reply, p.data.repoId);
      if (!repo) return;
      try {
        await deleteNote(repo.id, p.data.id);
        return { ok: true };
      } catch (err) {
        return sendNoteError(reply, err);
      }
    },
  );

  app.get("/me/projects/:repoId/coverage", { preHandler: requireTeam }, async (req, reply) => {
    const p = RepoParams.safeParse(req.params);
    if (!p.success) return reply.code(404).send({ error: "not_found" });
    const repo = await ownRepo(req, reply, p.data.repoId);
    if (!repo) return;
    return coverageOf(repo.id);
  });

  // Problem: mark as a false alarm (dismiss) or undo (reopen)
  for (const [action, status] of [
    ["dismiss", "dismissed"],
    ["reopen", "open"],
  ] as const) {
    app.post(
      `/me/projects/:repoId/bugs/:id/${action}`,
      { preHandler: requireTeamPermission("bugs.mark") },
      async (req, reply) => {
        const p = NoteParams.safeParse(req.params);
        if (!p.success) return reply.code(404).send({ error: "not_found" });
        const repo = await ownRepo(req, reply, p.data.repoId);
        if (!repo) return;
        const bug = await setBugStatus(
          repo.id,
          p.data.id,
          status,
          `dashboard:${req.user!.email ?? req.user!.id}`,
        );
        if (!bug) return reply.code(404).send({ error: "not_found" });
        return { ok: true, reproduced: status === "dismissed" && bug.dismissedDespiteRepro };
      },
    );
  }

  app.delete(
    "/me/projects/:repoId/pages/:id",
    { preHandler: requireTeamPermission("project.settings") },
    async (req, reply) => {
      const p = NoteParams.safeParse(req.params);
      if (!p.success) return reply.code(404).send({ error: "not_found" });
      const repo = await ownRepo(req, reply, p.data.repoId);
      if (!repo) return;
      if (!(await deletePage(repo.id, p.data.id)))
        return reply.code(404).send({ error: "not_found" });
      return { ok: true };
    },
  );

  app.delete(
    "/me/projects/:repoId/prs/:pr/notes",
    { preHandler: requireTeamPermission("project.settings") },
    async (req, reply) => {
      const p = PrParams.safeParse(req.params);
      if (!p.success) return reply.code(404).send({ error: "not_found" });
      const repo = await ownRepo(req, reply, p.data.repoId);
      if (!repo) return;
      return { deleted: await deletePrNotes(repo.id, p.data.pr) };
    },
  );
}
