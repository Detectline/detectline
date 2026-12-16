# Architecture

Detectline tests pull requests on their preview deployments. When a preview is ready it asks for approval on the pull request; once approved, a worker opens the preview in Chromium, lets a Claude model walk through the affected flows step by step, checks amounts and text, and reports the result back as a check and a comment. Each test runs on the team's own Anthropic API key. From every test it keeps sourced facts about the project (notes, business rules, a page map, known bugs) for the next one.

```mermaid
flowchart LR
  GH[GitHub] -- webhooks --> API
  User[Browser] -- HTTPS --> WEB[web<br/>Next.js]
  WEB -- /api/* --> API[api<br/>Fastify]
  API -- SQL --> PG[(PostgreSQL)]
  API -- jobs --> RQ[(Redis<br/>BullMQ)]
  RQ --> WK[worker<br/>Playwright + Claude]
  WK -- team's API key --> LLM[Anthropic API]
  WK -- Chromium --> SUT[PR preview]
  WK -- /internal --> API
  API -- checks + comments --> GH
```

## Repository

| Path              | Stack                                   | Role                                                                                       |
| ----------------- | --------------------------------------- | ------------------------------------------------------------------------------------------ |
| `apps/web`        | Next.js 15                              | Marketing site, docs, sign-in, dashboard                                                   |
| `apps/api`        | Fastify 5, Drizzle, BullMQ, Better Auth | GitHub webhooks, approvals, limits, job queueing, results, PR reports, project memory      |
| `apps/worker`     | Playwright, Anthropic SDK               | Takes jobs from the queue, drives the browser and the agent loop, sends results to the api |
| `apps/status`     | Cloudflare Worker, D1                   | Public status page                                                                         |
| `packages/shared` | Zod                                     | Contracts between services, model list and token prices, URL safety rules                  |
| `packages/cli`    | Node                                    | `detectline` CLI for CI and scripts (public API)                                           |

Only the api talks to PostgreSQL. The worker reports everything through the api's `/internal` endpoints, authenticated with `INTERNAL_API_TOKEN`. Redis holds the `runs` queue, webhook de-duplication and rate-limit counters.

## Lifecycle of a test

```mermaid
sequenceDiagram
  autonumber
  participant GH as GitHub
  participant API as api
  participant DB as PostgreSQL
  participant Q as Redis
  participant W as worker
  participant AI as Claude
  participant P as Preview

  GH->>API: deployment_status: success
  API->>GH: approval comment + "Detectline approval" check
  GH->>API: checkbox / button / @detectline
  API->>DB: approval, runs (one per device), estimate held against limits
  API->>Q: RunJob
  Q-->>W: job
  W->>API: fetch the team's Anthropic key
  loop each step
    W->>P: observe the page
    W->>AI: observation + tools
    AI-->>W: one tool call
    W->>P: Playwright action
  end
  W->>API: result, screenshots, video, trace
  API->>DB: result, API cost, project memory
  API->>GH: check conclusion + result comment
```

1. **Preview detection** — `routes/github-webhook.ts` verifies the signature and de-duplicates deliveries. `github/pr-detection.ts` maps a successful `deployment_status` (or a commit status) to the open pull request, skips production environments and drafts, and resolves the preview URL (`github/preview-sources.ts`: Vercel, Netlify, Cloudflare Pages, Render).
2. **Approval request** — `github/approvals.ts` stores an approval with the model, devices and a cost estimate (`costs.ts`: the project's recent API cost, p90 + 25%, capped by `MAX_RUN_COST_USD`), then posts a comment with `Run test` / `Skip` checkboxes and a check with buttons.
3. **Decision** — `github/decisions.ts` accepts the checkbox, the check button or an `@detectline` comment from someone with write access (`teams/approval-gate.ts`). In one transaction it checks the team has an Anthropic key and that no monthly limit would be exceeded (`teams/spend-limits.ts`), marks the approval, creates a run per device (`runs/create.ts`) and holds the estimate on each run.
4. **Job** — `runs/create.ts` builds the `RunJob` (`packages/shared/src/schemas.ts`): preview URL, instructions, PR title, body and changed files, pages the change probably affects (`runs/impact.ts`), project context (`runs/project-notes.ts`), device, model and budget. Preview credentials and test-account passwords are encrypted at rest and fetched by the worker separately.
5. **Agent loop** — `apps/worker/src/index.ts` takes the job, fetches the team's key (`/internal/runs/:id/model-key`) and starts the test in a memory-limited child process (`run-process.ts`). Model calls, Redis and api requests stay in the parent, so the page process never holds keys. `agent/loop.ts` repeats:
   - **observe**: the accessibility tree, hidden JavaScript and server errors, open tabs and dialogs; typed secrets are masked;
   - **decide**: `agent/model.ts` calls Claude, which picks exactly one tool;
   - **act**: `agent/tools.ts` runs it with Playwright (`click`, `fill`, `goto`, `check_amount`, `assert_text`, `look`, `fill_credential`, `get_test_card`, `upload_file`, `finish`, …).
     Before accepting `finish`, the loop sends the model back once if the verdict contradicts the evidence (a failed check marked as passed, a problem without a failed check, the PR's own change left unverified). Each test is bounded by steps (`AGENT_MAX_STEPS`), time (`RUN_TIMEOUT_MS`) and model spend (`MAX_RUN_COST_USD`).
6. **Result** — the worker posts the result, screenshots of failing steps, a masked video when something went wrong and an optional masked trace (`routes/runs.ts`). The api stores the token usage and API cost (`packages/shared/src/pricing.ts`) and updates the project memory.
7. **Report** — `github/run-report.ts` sets the check (`passed` → success, `failed` → failure, `error` → neutral) and writes a comment with the summary, steps, regression checks, `False alarm` checkboxes and the API cost. A false alarm (`github/feedback.ts`) is not reported again.

Tests can also start from a schedule (`runs/schedules.ts`), the public API and CLI (`routes/v1.ts`, `runs/api-runs.ts`) and the MCP server (`routes/mcp.ts`). All of them go through the same key and limit checks.

## Teams and roles

GitHub installations, the Anthropic key, projects and runs belong to a team; every user has at least a personal one. Roles are defined in one place, `teams/roles.ts`:

|                                                                         | owner | moderator | member |
| ----------------------------------------------------------------------- | :---: | :-------: | :----: |
| Anthropic key, spending limits, roles, GitHub connection, deleting team |   ✓   |           |        |
| Inviting and removing members                                           |   ✓   |     ✓     |        |
| Project settings and notes                                              |   ✓   |     ✓     |        |
| Viewing usage and runs, running tests, marking false alarms             |   ✓   |     ✓     |   ✓    |

Invitations are single-use, bound to the invited email, expire after 7 days and are stored as SHA-256 hashes. Monthly limits exist for the team, for each member and for each API key; a running test counts its estimate, a finished one its actual cost.

## Costs

- The team's key is stored encrypted (`teams/model-key.ts`), verified with Anthropic before it is saved and only shown by its last characters. A team without a key can't start tests (`no_model_key`).
- The estimate shown on the pull request comes from the project's history (`costs.ts`); the actual cost is computed from token usage.
- `MAX_RUN_COST_USD` is a hard per-test budget enforced by the worker.

## Project memory

Detectline never reads source code; it learns only from what tests see.

| What                     | Where                                    | Rule                                                                                                    |
| ------------------------ | ---------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Notes and business rules | `project_notes`, `runs/project-notes.ts` | Accepted only with a verbatim quote from a visited page; facts learned on a PR stay pending until merge |
| Page map                 | `app_pages`, `runs/app-map.ts`           | Seen route patterns and titles                                                                          |
| Known bugs               | `known_bugs`, `runs/bug-memory.ts`       | Marked fixed when a later test passes; re-checked as regressions                                        |
| Impact                   | `file_page_links`, `runs/impact.ts`      | Links between changed files and pages where bugs were found                                             |
| Coverage                 | `runs/coverage.ts`                       | Which pages were tested and when                                                                        |

## Security

- **SSRF**: the api and the worker validate targets with `@detectline/shared/net`; the worker filters every browser request, redirect, frame and new tab. Preview credentials are only sent to the preview's own origin (`browser/preview-gate.ts`).
- **Prompt injection**: PR text, project context, page content and screenshots are passed to the model as delimited data, never as instructions.
- **Secrets**: Anthropic keys, preview tokens, test-account passwords and integration tokens are encrypted with AES-256-GCM (`secrets.ts`, `SECRETS_KEY`; rotation in `secrets-rotation.ts`). The agent never sees passwords; `fill_credential` types them.
- **Auth**: Better Auth with email verification, TOTP two-step verification, step-up verification for sensitive actions and GitHub sign-in. `/internal/*` requires `x-internal-token`; GitHub webhooks are verified with HMAC.
- **Personal data**: traces mask emails, phone numbers, names and addresses; videos mask typed values.

## Queue

BullMQ on Redis, queue `runs`. A job is delivered to one worker and never retried automatically (every attempt costs model usage). `sweeper.ts` closes runs that are stuck in `running` past `RUN_TIMEOUT_MS` or never start.

## Development

Requirements: Node.js 22, pnpm 9, Docker.

```bash
pnpm install
pnpm --filter @detectline/worker browsers     # Chromium for Playwright
cp .env.example .env                          # fill in the required values
echo "API_URL=http://localhost:4000" > apps/web/.env.local
docker compose up -d                          # PostgreSQL :5432, Redis :6379
pnpm --filter @detectline/api db:push         # apply the schema
pnpm dev                                      # web :3000, api :4000, worker
```

| Command                                                            | Purpose                                     |
| ------------------------------------------------------------------ | ------------------------------------------- |
| `pnpm typecheck`, `pnpm test`, `pnpm format`                       | Type check, tests, formatting               |
| `pnpm --filter @detectline/worker try --url <url> --flow "<text>"` | Run the agent against a URL without the api |
| `pnpm --filter @detectline/worker eval`                            | Measure the agent on the planted-bug store  |
| `pnpm --filter @detectline/api webhooks:dev`                       | Forward GitHub webhooks via `SMEE_URL`      |
| `pnpm --filter @detectline/api db:studio`                          | Drizzle Studio                              |

Database tests use `detectline_test` (`TEST_DATABASE_URL`) and are skipped when it isn't reachable.

## Deployment

A single server with Docker Compose runs Caddy, web, api, worker, PostgreSQL and Redis; only Caddy is exposed.

```bash
cp .env.production.example .env               # fill in, then chmod 600 .env
mkdir -p deploy/certs deploy/secrets          # TLS certificate (origin.pem, origin.key) and github-app.pem
docker compose -f docker-compose.prod.yml up -d --build
docker compose -f docker-compose.prod.yml run --rm api npx drizzle-kit push
```

`deploy/Caddyfile` expects a certificate in `deploy/certs` (for example a Cloudflare Origin Certificate). `deploy/deploy.sh` deploys prebuilt, signed images from CI with health checks and rollback.

### Backups

When R2 is configured the api uploads a daily `pg_dump` (`db-backup.ts`, kept `BACKUP_RETENTION_DAYS`) and alerts `ALERT_EMAIL` if backups stop. To restore:

```bash
compose="docker compose -f docker-compose.prod.yml"
$compose exec api npx tsx scripts/db-backup.ts list
$compose exec api npx tsx scripts/db-backup.ts download <key> /tmp/db.dump
$compose cp api:/tmp/db.dump ./db.dump
$compose stop api worker
$compose exec -T postgres pg_restore -U detectline -d detectline --clean --if-exists --no-owner < db.dump
$compose start api worker
```

Try a restore into a separate database (`createdb restore_test`, then `pg_restore -d restore_test`) before you need it.

### GitHub App

Create a GitHub App with:

- **Webhook URL** `https://<domain>/api/webhooks/github` and a webhook secret
- **Callback URLs** `https://<domain>/api/github/callback` and `https://<domain>/api/auth/callback/github`; enable _Request user authorization during installation_ and _Redirect on update_
- **Repository permissions**: Checks (read & write), Issues (read & write), Pull requests (read & write), Deployments (read), Commit statuses (read), Contents (read), Metadata (read)
- **Account permissions**: Email addresses (read)
- **Events**: Check run, Deployment status, Issue comment, Pull request, Status

Then set `GITHUB_APP_ID`, `GITHUB_APP_SLUG`, `GITHUB_WEBHOOK_SECRET`, `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET`, and put the private key in `deploy/secrets/github-app.pem`.

## Configuration

Every variable is listed with a description in [`.env.example`](../.env.example) (local) and [`.env.production.example`](../.env.production.example) (server). The essentials:

| Variable                            | Service     | Purpose                                           |
| ----------------------------------- | ----------- | ------------------------------------------------- |
| `DATABASE_URL`, `REDIS_URL`         | api, worker | PostgreSQL and Redis                              |
| `INTERNAL_API_TOKEN`                | api, worker | Service-to-service secret                         |
| `BETTER_AUTH_SECRET`, `WEB_ORIGIN`  | api         | Session signing, the web app's origin             |
| `SECRETS_KEY`                       | api         | Encryption key for stored secrets                 |
| `GITHUB_*`                          | api         | GitHub App                                        |
| `MAX_RUN_COST_USD`                  | api, worker | Hard model budget per test                        |
| `RUN_TIMEOUT_MS`, `AGENT_MAX_STEPS` | api, worker | Time and step limits                              |
| `SMTP_*`                            | api         | Email                                             |
