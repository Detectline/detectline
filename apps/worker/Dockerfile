# Production image for the worker (BullMQ + Playwright + Claude). Built from the repository root:
#   docker build -f apps/worker/Dockerfile .
#
# The Playwright image ships Chromium and WebKit (iPhone tests).
# Note: the image tag must match the Playwright version pinned in apps/worker/package.json (1.65.1)
# exactly; otherwise the image's Chromium revision won't match the library.
# Node 25+ no longer ships corepack, so pnpm is installed directly with npm.
FROM mcr.microsoft.com/playwright:v1.65.1-noble
RUN npm install -g pnpm@9.15.0
WORKDIR /repo

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/worker/package.json apps/worker/
COPY packages/shared/package.json packages/shared/
RUN pnpm install --frozen-lockfile --filter @detectline/worker...

COPY packages/shared packages/shared
COPY apps/worker apps/worker

ENV NODE_ENV=production
WORKDIR /repo/apps/worker
USER pwuser
CMD ["node", "--import", "tsx", "src/index.ts"]
