# api (Fastify) production image. Built from the repository root:
#   docker build -f apps/api/Dockerfile .
# Runs with tsx without compiling TypeScript; the shared package comes in as source too.
FROM node:22-slim
# pg_dump for the daily database backup (db-backup.ts). The server is PostgreSQL 16, so the client
# must be 16 too: Debian's own package may lag behind, so PostgreSQL's official repository is used.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl \
  && install -d /usr/share/postgresql-common/pgdg \
  && curl -fsSL -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc https://www.postgresql.org/media/keys/ACCC4CF8.asc \
  && . /etc/os-release \
  && echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt ${VERSION_CODENAME}-pgdg main" > /etc/apt/sources.list.d/pgdg.list \
  && apt-get update \
  && apt-get install -y --no-install-recommends postgresql-client-16 \
  && apt-get purge -y curl && apt-get autoremove -y \
  && rm -rf /var/lib/apt/lists/*
RUN corepack enable
WORKDIR /repo

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/api/package.json apps/api/
COPY packages/shared/package.json packages/shared/
RUN pnpm install --frozen-lockfile --filter @detectline/api...

COPY packages/shared packages/shared
COPY apps/api apps/api
RUN mkdir -p /repo/apps/api/data/screenshots /repo/apps/api/data/traces /repo/apps/api/data/videos && chown -R node:node /repo/apps/api/data

ENV NODE_ENV=production
WORKDIR /repo/apps/api
USER node
EXPOSE 4000
# Schema update: docker compose -f docker-compose.prod.yml run --rm api npx drizzle-kit push
CMD ["node", "--import", "tsx", "src/index.ts"]
