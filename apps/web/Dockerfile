# Production image for web (Next.js). Built from the repository root:
#   docker build -f apps/web/Dockerfile .
FROM node:22-slim AS base
RUN corepack enable
WORKDIR /repo

# 1. Dependencies: manifests first, so this layer isn't reinstalled when code changes
FROM base AS build
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/web/package.json apps/web/
COPY packages/shared/package.json packages/shared/
RUN pnpm install --frozen-lockfile --filter @detectline/web...

# 2. Build. The rewrite target (the api's internal address) is fixed at build time.
COPY packages/shared packages/shared
COPY apps/web apps/web
ARG API_URL=http://api:4000
# The public address of the site (canonical links, sitemap, social cards)
ARG NEXT_PUBLIC_SITE_URL=https://detectline.ai
ENV API_URL=$API_URL NEXT_PUBLIC_SITE_URL=$NEXT_PUBLIC_SITE_URL NEXT_OUTPUT=standalone NEXT_TELEMETRY_DISABLED=1
RUN pnpm --filter @detectline/web build

# 3. Runtime image: only the standalone output, static files and public
FROM node:22-slim AS run
WORKDIR /app
ENV NODE_ENV=production PORT=3000 HOSTNAME=0.0.0.0 NEXT_TELEMETRY_DISABLED=1
COPY --from=build --chown=node:node /repo/apps/web/.next/standalone ./
COPY --from=build --chown=node:node /repo/apps/web/.next/static ./apps/web/.next/static
COPY --from=build --chown=node:node /repo/apps/web/public ./apps/web/public
USER node
EXPOSE 3000
CMD ["node", "apps/web/server.js"]
