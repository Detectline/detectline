/**
 * Run endpoints.
 *
 * For users (session required):
 *   GET  /runs/:id                  read a run
 *   GET  /runs/:id/screenshots/:f   step screenshot (for members of the run's team)
 *   GET  /runs/:id/video            the run's masked video (for team members; supports Range)
 *   GET  /runs/:id/repro.spec.ts    Playwright test that reproduces the run on the developer's
 *                                   machine (for team members; packages/shared/src/repro.ts)
 *
 * For the worker (x-internal-token required):
 *   GET  /internal/runs/:id/access       Vercel protection secret and test accounts (decrypted)
 *   GET  /internal/runs/:id/model-key    the Anthropic key the test runs on (team's, else server's)
 *   POST /internal/runs/:id/started      run started: queued -> running, GitHub check in_progress
 *   POST /internal/runs/:id/screenshots  masked screenshot of a failed step
 *   POST /internal/runs/:id/video        masked video of a run that found a problem or couldn't finish (WebM)
 *   POST /internal/runs/:id/trace        training trace (TRACES_DIR/<id>.jsonl)
 *   POST /internal/runs/:id/result       result: save it, update project notes,
 *                                        report to the PR
 */
import { clientIp } from "../client-ip";
import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { and, count, desc, eq, isNotNull, isNull, sql } from "drizzle-orm";
import {
  CreateRunRequest,
  RunDevice,
  RunResult,
  buildReproSpec,
  RunTrainingTrace,
  costUsd,
  type Usage,
} from "@detectline/shared";
import { assertPublicUrl, UnsafeUrlError } from "@detectline/shared/net";
import { db } from "../db/client";
import { modelKeyFor } from "../teams/model-key";
import { RUNS_BLOCKED_TEXT, runsBlocked } from "../teams/run-block";
import { repoSettings, runs } from "../db/schema";
import { saveDiscoveredContext } from "../runs/project-notes";
import { savePages } from "../runs/app-map";
import { openBugsOfRun, processRunBugs } from "../runs/bug-memory";
import { recordScheduledResult } from "../runs/schedules";
import { compareAndStoreSnapshots } from "../runs/visual";
import { notifyRunFinished } from "../notify";
import { recordImpact } from "../runs/impact";
import { recordPerformance } from "../runs/perf";
import { loadRunAccess } from "./access";
import { enqueueRun, insertRun, trainingOptedOut } from "../runs/create";
import { env } from "../env";
import { requireTeam } from "../teams/context";
import { parseRange } from "../http-range";
import { inBackground } from "../background";
import { putTrace, traceKey, traceStoreEnabled } from "../trace-store";
import { reportInBackground, reportRunFinished, reportRunStarted } from "../github/run-report";

const isUuid = (id: string) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);

// Maps the usage the worker sent to runs columns. All empty without usage.
function usageColumns(usage: Usage | undefined) {
  if (!usage) {
    return {
      model: null,
      modelCalls: null,
      inputTokens: null,
      outputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      costUsd: null,
    };
  }
  return {
    model: usage.model,
    modelCalls: usage.modelCalls,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cacheReadTokens: usage.cacheReadTokens,
    cacheWriteTokens: usage.cacheWriteTokens,
    costUsd: costUsd(usage),
  };
}

/** Registers the run routes (only when RUNS_ENABLED=true, see index.ts). */
export async function runRoutes(app: FastifyInstance) {
  // Public endpoints are open to signed-in users only.
  // Everyone sees their selected team's runs (another team's are 404).

  // A single run's details. Someone else's run is 404 too (its existence isn't leaked).
  app.get<{ Params: { id: string } }>(
    "/runs/:id",
    { preHandler: requireTeam },
    async (req, reply) => {
      const [run] = isUuid(req.params.id)
        ? await db
            .select()
            .from(runs)
            .where(and(eq(runs.id, req.params.id), eq(runs.teamId, req.team!.id)))
        : [];
      if (!run) return reply.code(404).send({ error: "not_found" });
      return run;
    },
  );

  // Problem screenshot. Only members of the run's team can download it;
  // the file name and resolved path are checked against path traversal.
  app.get<{ Params: { id: string; file: string } }>(
    "/runs/:id/screenshots/:file",
    { preHandler: requireTeam },
    async (req, reply) => {
      const { id, file } = req.params;
      if (!isUuid(id) || !SCREENSHOT_FILE_RE.test(file)) {
        return reply.code(404).send({ error: "not_found" });
      }
      const [run] = await db
        .select({ id: runs.id })
        .from(runs)
        .where(and(eq(runs.id, id), eq(runs.teamId, req.team!.id)));
      if (!run) return reply.code(404).send({ error: "not_found" });

      const baseDir = path.resolve(env.screenshotsDir);
      const targetPath = path.resolve(baseDir, id, file);
      if (!targetPath.startsWith(`${baseDir}${path.sep}`)) {
        return reply.code(404).send({ error: "not_found" });
      }

      try {
        const png = await readFile(targetPath);
        return reply
          .header("content-type", "image/png")
          .header("x-content-type-options", "nosniff")
          .header("cache-control", "private, max-age=86400")
          .send(png);
      } catch {
        return reply.code(404).send({ error: "not_found" });
      }
    },
  );

  // Playwright test generated from the run's steps: with `npx playwright test` the developer
  // repeats what Detectline did on their own machine (on a failed run it breaks at the same check
  // and passes once fixed). Regenerated from the steps in the database on every request.
  // Secret values aren't written to the file; they're read from environment variables.
  app.get<{ Params: { id: string } }>(
    "/runs/:id/repro.spec.ts",
    { preHandler: requireTeam },
    async (req, reply) => {
      const { id } = req.params;
      if (!isUuid(id)) return reply.code(404).send({ error: "not_found" });
      const [run] = await db
        .select()
        .from(runs)
        .where(and(eq(runs.id, id), eq(runs.teamId, req.team!.id)));
      if (!run) return reply.code(404).send({ error: "not_found" });
      if (!REPRO_STATUSES.has(run.status) || !run.steps?.length) {
        return reply.code(409).send({ error: "not_reproducible" });
      }
      const device = RunDevice.safeParse(run.device);
      const spec = buildReproSpec({
        runId: run.id,
        baseUrl: run.baseUrl,
        flowName: run.flowName,
        status: run.status,
        steps: run.steps,
        summary: run.summary,
        device: device.success ? device.data : "desktop",
        prNumber: run.prNumber,
      });
      return reply
        .header("content-type", "text/plain; charset=utf-8")
        .header("x-content-type-options", "nosniff")
        .header("cache-control", "private, no-store")
        .header(
          "content-disposition",
          `attachment; filename="${spec.filename.replace(/[^\w.-]/g, "_")}"`,
        )
        .send(spec.content);
    },
  );

  // The run's video. Team members can watch it. Single-range Range requests are supported (206)
  // so the browser can seek.
  app.get<{ Params: { id: string } }>(
    "/runs/:id/video",
    { preHandler: requireTeam },
    async (req, reply) => {
      const { id } = req.params;
      if (!isUuid(id)) return reply.code(404).send({ error: "not_found" });
      const [run] = await db
        .select({ videoKey: runs.videoKey })
        .from(runs)
        .where(and(eq(runs.id, id), eq(runs.teamId, req.team!.id)));
      if (!run?.videoKey || run.videoKey !== `${id}.webm`) {
        return reply.code(404).send({ error: "not_found" });
      }
      const file = path.join(path.resolve(env.videosDir), run.videoKey);
      let size: number;
      try {
        size = (await stat(file)).size;
      } catch {
        return reply.code(404).send({ error: "not_found" });
      }
      reply
        .header("content-type", "video/webm")
        .header("x-content-type-options", "nosniff")
        .header("accept-ranges", "bytes")
        .header("cache-control", "private, max-age=86400");
      const range = parseRange(req.headers.range, size);
      if (range === "invalid") {
        return reply.code(416).header("content-range", `bytes */${size}`).send();
      }
      if (range) {
        return reply
          .code(206)
          .header("content-range", `bytes ${range.start}-${range.end}/${size}`)
          .header("content-length", range.end - range.start + 1)
          .send(createReadStream(file, range));
      }
      return reply.header("content-length", size).send(createReadStream(file));
    },
  );

  // ---------------------------------------------------------------
  // Internal endpoints (called only by the worker, protected by a token)
  // ---------------------------------------------------------------
  app.register(async (internal) => {
    internal.addContentTypeParser("image/png", { parseAs: "buffer" }, (_req, body, done) => {
      done(null, body);
    });
    internal.addContentTypeParser("video/webm", { parseAs: "buffer" }, (_req, body, done) => {
      done(null, body);
    });
    internal.addContentTypeParser(
      "application/x-ndjson",
      { parseAs: "string" },
      (_req, body, done) => {
        done(null, body);
      },
    );

    internal.addHook("onRequest", async (req, reply) => {
      if (req.headers["x-internal-token"] !== env.internalToken) {
        return reply.code(401).send({ error: "unauthorized" });
      }
    });

    // Vercel protection secret and test accounts (decrypted) for the run's repository. Only given
    // while the run is in progress; the worker keeps them in memory and writes them nowhere (routes/access.ts).
    internal.get<{ Params: { id: string } }>("/internal/runs/:id/access", async (req, reply) => {
      if (!isUuid(req.params.id)) return reply.code(404).send({ error: "not_found" });
      const access = await loadRunAccess(req.params.id, req.log);
      if (!access) return reply.code(404).send({ error: "not_found" });
      return access;
    });

    // The Anthropic key for this test: the team's own, or the server's fallback. Like the access
    // details above, the worker keeps it in memory only.
    internal.get<{ Params: { id: string } }>("/internal/runs/:id/model-key", async (req, reply) => {
      if (!isUuid(req.params.id)) return reply.code(404).send({ error: "not_found" });
      const [run] = await db
        .select({ teamId: runs.teamId })
        .from(runs)
        .where(eq(runs.id, req.params.id));
      if (!run) return reply.code(404).send({ error: "not_found" });
      const key = await modelKeyFor(run.teamId);
      if (!key) return reply.code(404).send({ error: "no_key" });
      return { apiKey: key.key, source: key.source };
    });

    // The worker picked up the job. Only a "queued" run can start: if the same job arrives twice
    // (worker crashed, BullMQ retried) it returns 409 and the worker doesn't run it.
    internal.post<{ Params: { id: string } }>("/internal/runs/:id/started", async (req, reply) => {
      if (!isUuid(req.params.id)) return reply.code(404).send({ error: "not_found" });
      const now = new Date();
      const [run] = await db
        .update(runs)
        .set({ status: "running", startedAt: now, updatedAt: now })
        .where(and(eq(runs.id, req.params.id), eq(runs.status, "queued")))
        .returning({ id: runs.id });
      if (run) {
        const id = run.id;
        reportInBackground(req.log, "started", () => reportRunStarted(id));
        return { ok: true };
      }

      const [existing] = await db
        .select({ status: runs.status })
        .from(runs)
        .where(eq(runs.id, req.params.id));
      if (!existing) return reply.code(404).send({ error: "not_found" });
      return reply.code(409).send({ error: "not_queued", status: existing.status });
    });

    // Screenshot of a failed step (masked by the worker). The returned key is written to the step.
    internal.post<{ Params: { id: string }; Querystring: { step?: string } }>(
      "/internal/runs/:id/screenshots",
      { bodyLimit: MAX_SCREENSHOT_BYTES },
      async (req, reply) => {
        const { id } = req.params;
        if (!isUuid(id)) return reply.code(400).send({ error: "invalid_run_id" });

        if (
          !Buffer.isBuffer(req.body) ||
          req.body.length < 8 ||
          !req.body.subarray(0, 8).equals(PNG_MAGIC)
        ) {
          return reply.code(400).send({ error: "invalid_png" });
        }

        const [run] = await db.select({ id: runs.id }).from(runs).where(eq(runs.id, id));
        if (!run) return reply.code(404).send({ error: "not_found" });

        const stepPart = /^\d+$/.test(req.query?.step ?? "") ? `step-${req.query.step}` : "error";
        const filename = `${stepPart}-${randomUUID().slice(0, 8)}.png`;
        const runDir = path.resolve(env.screenshotsDir, id);
        await mkdir(runDir, { recursive: true });
        await writeFile(path.join(runDir, filename), req.body);

        return reply.code(201).send({ screenshotKey: `${id}/${filename}` });
      },
    );

    // Masked video of a run that found a problem or couldn't finish. The worker sends it after the
    // result; one file per run (overwritten if it arrives again).
    internal.post<{ Params: { id: string } }>(
      "/internal/runs/:id/video",
      { bodyLimit: MAX_VIDEO_BYTES },
      async (req, reply) => {
        const { id } = req.params;
        if (!isUuid(id)) return reply.code(400).send({ error: "invalid_run_id" });
        if (
          !Buffer.isBuffer(req.body) ||
          req.body.length < 4 ||
          !req.body.subarray(0, 4).equals(WEBM_MAGIC)
        ) {
          return reply.code(400).send({ error: "invalid_webm" });
        }
        const [run] = await db.select({ id: runs.id }).from(runs).where(eq(runs.id, id));
        if (!run) return reply.code(404).send({ error: "not_found" });

        const videoKey = `${id}.webm`;
        await mkdir(env.videosDir, { recursive: true });
        await writeFile(path.join(env.videosDir, videoKey), req.body);
        await db.update(runs).set({ videoKey }).where(eq(runs.id, id));
        return reply.code(201).send({ videoKey });
      },
    );

    // Saves the masked training trace (JSONL) for the fine-tuning dataset.
    internal.post<{ Params: { id: string } }>(
      "/internal/runs/:id/trace",
      { bodyLimit: MAX_TRACE_BYTES },
      async (req, reply) => {
        const { id } = req.params;
        if (!isUuid(id)) return reply.code(400).send({ error: "invalid_run_id" });

        let rawPayload: unknown;
        if (typeof req.body === "string") {
          const firstLine = req.body.trim().split(/\r?\n/, 1)[0];
          if (!firstLine) return reply.code(400).send({ error: "invalid_trace" });
          try {
            rawPayload = JSON.parse(firstLine);
          } catch {
            return reply.code(400).send({ error: "invalid_trace" });
          }
        } else {
          rawPayload = req.body;
        }

        const parsed = RunTrainingTrace.safeParse(rawPayload);
        if (!parsed.success) return reply.code(400).send({ error: "invalid_trace" });
        if (parsed.data.runId !== id) return reply.code(400).send({ error: "run_id_mismatch" });

        const [run] = await db
          .select({ id: runs.id, repoId: runs.repoId })
          .from(runs)
          .where(eq(runs.id, id));
        if (!run) return reply.code(404).send({ error: "not_found" });
        // No trace is written if the repository opted out of training data (the worker shouldn't collect it anyway)
        if (await trainingOptedOut(run.repoId)) return reply.code(204).send();

        await mkdir(env.tracesDir, { recursive: true });
        const filename = `${id}.jsonl`;
        const body = `${JSON.stringify(parsed.data)}\n`;
        await writeFile(path.join(env.tracesDir, filename), body, "utf8");
        // Durable copy: R2. If it fails, the copy on disk is retried during cleanup
        if (traceStoreEnabled()) {
          await putTrace(traceKey(run.repoId, id), body).catch((err: unknown) =>
            req.log.warn({ err, run: id }, "Couldn't upload the training trace to R2; will retry during cleanup"),
          );
        }

        return reply.code(201).send({ traceKey: filename });
      },
    );

    // Run finished: write the result, usage and cost. Only a "running" run can finish.
    internal.post<{ Params: { id: string } }>("/internal/runs/:id/result", async (req, reply) => {
      if (!isUuid(req.params.id)) return reply.code(404).send({ error: "not_found" });
      const result = RunResult.parse(req.body);
      // If the worker stopped at a verification screen (CAPTCHA, email confirmation) it sends
      // "error" + incomplete: not a problem, the agent worked up to there. Stored as "incomplete" and
      // counted like a finished test. Older workers don't send incomplete.
      const status = result.status === "error" && result.incomplete ? "incomplete" : result.status;
      const now = new Date();
      const usage = usageColumns(result.usage);

      const [run] = await db
        .update(runs)
        .set({
          status,
          summary: result.summary,
          steps: result.steps,
          ...usage,
          durationMs: result.durationMs ?? null,
          reproduction: result.reproduction ?? null,
          accessibility: result.accessibility?.length ? result.accessibility : null,
          finishedAt: now,
          updatedAt: now,
        })
        .where(and(eq(runs.id, req.params.id), eq(runs.status, "running")))
        .returning({
          id: runs.id,
          repoId: runs.repoId,
          trigger: runs.trigger,
          device: runs.device,
          prNumber: runs.prNumber,
        });
      if (run) {
        // The site's own language: later tests open in it when the project has no language set
        if (result.siteLanguage && run.repoId) {
          await db
            .insert(repoSettings)
            .values({ repoId: run.repoId, detectedLocale: result.siteLanguage })
            .onConflictDoUpdate({
              target: repoSettings.repoId,
              set: { detectedLocale: result.siteLanguage },
            })
            .catch((err: unknown) =>
              req.log.warn({ err, run: run.id }, "Couldn't save the site's language"),
            );
        }
        if (result.usage && usage.costUsd === null) {
          req.log.warn({ model: result.usage.model }, "No price for this model (@detectline/shared models)");
        }
        // Visual comparison: pages that changed since the previous passing run (info; runs/visual.ts).
        // Before the PR comment, so it gets a line in it
        if (
          result.pageSnapshots?.length &&
          (result.status === "passed" || result.status === "failed")
        ) {
          try {
            const changes = await compareAndStoreSnapshots(
              run,
              result.status,
              result.pageSnapshots,
            );
            if (changes.length)
              req.log.info({ run: run.id, pages: changes.length }, "Visual change");
          } catch (err) {
            req.log.error({ err, run: run.id }, "Visual comparison failed");
          }
        }
        // Problem memory: new problems, fixed ones and ones that came back (runs/bug-memory.ts)
        if (result.status === "passed" || result.status === "failed") {
          try {
            const b = await processRunBugs(run.id, result.steps, result.reproduction);
            await recordImpact(run.id, result.steps);
            if (b.opened || b.fixed || b.regressed) {
              req.log.info({ run: run.id, ...b }, "Problem memory updated");
            }
          } catch (err) {
            req.log.error({ err, run: run.id }, "Couldn't update problem memory");
          }
        }
        // What the agent learned is added to the repository's notes: facts and flows only from tests
        // that finished without problems, payment providers also from ones that found problems (runs/project-notes.ts)
        const found = result.discoveredContext;
        if (found && (result.status === "passed" || result.status === "failed")) {
          try {
            const r = await saveDiscoveredContext(run.id, result.status, found);
            if (found.pages?.length) await savePages(run.id, found.pages);
            req.log.info(
              { run: run.id, status: result.status, saved: r.saved, skipped: r.skipped },
              "Project notes processed",
            );
          } catch (err) {
            req.log.error({ err, run: run.id }, "Couldn't save project notes");
          }
        }
        // Page performance: saved and compared with previous tests (warning only)
        if (
          result.performance?.length &&
          (result.status === "passed" || result.status === "failed")
        ) {
          try {
            const w = await recordPerformance(run.id, result.performance);
            if (w.length) req.log.info({ run: run.id, warnings: w.length }, "Performance warning");
          } catch (err) {
            req.log.error({ err, run: run.id }, "Couldn't save performance metrics");
          }
        }
        const id = run.id;
        reportInBackground(req.log, "result", () => reportRunFinished(id));
        // Scheduled test: its last status is written; if it found a problem, the project's
        // notifications (Slack, email). Not tied to GitHub, so no PR comment
        if (run.trigger === "schedule") {
          inBackground(req.log, "schedule", async () => {
            await recordScheduledResult(id, status);
            if (status !== "failed") return;
            const [done] = await db.select().from(runs).where(eq(runs.id, id));
            if (!done) return;
            const found = await openBugsOfRun(id).catch(() => []);
            await notifyRunFinished(
              done,
              "failure",
              done.summary ? done.summary.replace(/\s+/g, " ").slice(0, 600) : null,
              found.map((b) => ({ target: b.target, page: b.page })),
              (channel, err) => req.log.error({ err, channel }, "Couldn't send notification"),
            );
          });
        }
        return { ok: true };
      }

      // The run is no longer "running": most likely the sweeper marked it "error" on timeout but
      // the worker finished in the end. We don't write the result, but the tokens spent are real:
      // record the usage if it isn't recorded yet, so the cost isn't lost.
      const [late] = await db
        .update(runs)
        .set({ ...usage, updatedAt: now })
        .where(and(eq(runs.id, req.params.id), isNotNull(runs.startedAt), isNull(runs.model)))
        .returning({ status: runs.status });
      if (late) return reply.code(409).send({ error: "not_running", status: late.status });

      const [existing] = await db
        .select({ status: runs.status })
        .from(runs)
        .where(eq(runs.id, req.params.id));
      if (!existing) return reply.code(404).send({ error: "not_found" });
      return reply.code(409).send({ error: "not_running", status: existing.status });
    });
  });
}

const SCREENSHOT_FILE_RE = /^[a-z0-9_-]+\.png$/i;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_SCREENSHOT_BYTES = 5 * 1024 * 1024;
const MAX_TRACE_BYTES = 10 * 1024 * 1024;
// The repro file only for finished runs with steps
const REPRO_STATUSES = new Set(["passed", "failed"]);

// WebM (EBML) files start with these four bytes
const WEBM_MAGIC = Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);
// Same as the worker's limit (report.ts MAX_VIDEO_BYTES)
const MAX_VIDEO_BYTES = 50 * 1024 * 1024;
