# Contributing to Detectline

Thanks for helping out. This page covers how branches work, how to set up the project and what a pull request needs before it can be merged.

## Branches

| Branch        | What it is                                           | Who writes to it                           |
| ------------- | ---------------------------------------------------- | ------------------------------------------ |
| `main`        | The released code. Production runs from here.        | Only maintainers, by merging `development` |
| `development` | The next release. Every pull request is merged here. | Maintainers, by merging pull requests      |
| your branch   | One change: a fix, a feature or a doc update.        | You                                        |

The flow:

1. Branch off `development`: `git switch -c fix/coupon-rounding origin/development`.
2. Open a pull request into **`development`**. Pull requests into `main` are closed.
3. A maintainer reviews it and squash-merges it into `development`.
4. When `development` is ready for a release, a maintainer merges it into `main`.

Nobody pushes to `main` or `development` directly, maintainers included.

Name branches after what they do, with a prefix:

- `feat/…`: a new feature
- `fix/…`: a bug fix
- `docs/…`: documentation only
- `chore/…`: tooling, dependencies, cleanup

## Setup

You need Node 22, pnpm 9 and Docker.

```bash
pnpm install && pnpm --filter @detectline/worker browsers
cp .env.example .env && docker compose up -d
pnpm --filter @detectline/api db:push && pnpm dev
```

[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) explains how the pieces fit together. To try the agent against a local site without GitHub:

```bash
pnpm --filter @detectline/worker try --url http://localhost:3001 --flow "Add a product and check the cart total"
```

The worker's local tools (`try`, `eval`) read `ANTHROPIC_API_KEY` from `.env`. Queued tests always run on the team's own key.

## Before you open a pull request

Run these from the repository root. CI runs the same checks:

```bash
pnpm format
pnpm typecheck
pnpm test
pnpm --filter @detectline/web lint
```

- **Keep it small.** One change per pull request is easier to review than several mixed together.
- **Add tests** for bug fixes and new behavior. API tests that touch the database need the Postgres from `docker compose up`.
- **Don't change what the model sees by accident.** Prompt text, tool definitions and tool results are hashed into the recorded eval cassettes (`apps/worker/evals/cassettes`). If you change them on purpose, say so in the pull request. Check with:

  ```bash
  pnpm --filter @detectline/worker eval --replay evals/cassettes/haiku.jsonl
  ```

- **Schema changes** go in `apps/api/src/db/schema.ts` (drizzle push). Mention them in the pull request so they can be applied on deploy.
- **No secrets.** Never commit `.env` files, keys or tokens. CI runs gitleaks on every pull request.

## Writing the pull request

- A short title that says what changes, in the imperative: "Fix coupon rounding on the cart page".
- In the description: what changed, why, and how you tested it.
- Code, comments, commit messages and UI text are in English.

## Reporting bugs and security issues

- Bugs and feature ideas: open an issue with steps to reproduce.
- Security problems: don't open a public issue. Follow [detectline.ai/security](https://detectline.ai/security).

## License

By contributing, you agree that your contributions are licensed under the [MIT License](LICENSE).
