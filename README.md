<p align="center">
  <a href="https://detectline.ai">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="apps/web/public/brand/logo-light.png">
      <img src="apps/web/public/brand/logo.png" alt="Detectline" width="320">
    </picture>
  </a>
</p>

<h3 align="center">Nothing broken crosses the line.</h3>

<p align="center">
  Detectline tests every pull request on its preview deployment in a real browser,<br>
  the way your customers would use it, and reports what is broken before it is merged.
</p>

<p align="center">
  <a href="https://detectline.ai">Website</a>
  &nbsp;&nbsp;
  <a href="https://detectline.ai/docs">Docs</a>
  &nbsp;&nbsp;
  <a href="docs/ARCHITECTURE.md">Architecture</a>
  &nbsp;&nbsp;
  <a href="CONTRIBUTING.md">Contributing</a>
</p>

<br>

## How it works

1. A pull request gets a preview deployment on Vercel, Netlify, Cloudflare or Render.
2. Detectline posts the estimated API cost on the pull request, and a teammate approves the test.
3. An AI agent opens the preview, walks through the flows the change affects, and checks what it sees: totals and discounts, forms, sign-in, checkout and payment with sandbox cards, on desktop and on phones.
4. The result comes back as a check and a comment on the pull request, with every step, a screen recording and a Playwright test that reproduces the problem locally.

## Get started

Detectline runs on your own Anthropic API key, so you pay Anthropic directly for what your tests use (usually a few cents per pull request).

1. Sign up on [detectline.ai](https://detectline.ai), or run your own copy (see [Architecture → Deployment](docs/ARCHITECTURE.md#deployment)).
2. Paste an API key from the [Anthropic Console](https://console.anthropic.com/settings/keys) on the Usage page.
3. Install the GitHub app on your repositories. Your next pull request with a preview gets tested.

## Development

```bash
pnpm install && pnpm --filter @detectline/worker browsers
cp .env.example .env && docker compose up -d
pnpm --filter @detectline/api db:push && pnpm dev
```

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for how the pieces fit together, and [CONTRIBUTING.md](CONTRIBUTING.md) for the branch flow and what a pull request needs.

## License

[MIT](LICENSE)
