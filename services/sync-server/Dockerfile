FROM node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS build

RUN npm install -g pnpm@12.23.0 && pnpm --version
WORKDIR /repo

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY packages/sync-shared/package.json packages/sync-shared/package.json
COPY plugins/core/package.json plugins/core/package.json
COPY services/sync-server/package.json services/sync-server/package.json
RUN pnpm install --frozen-lockfile

COPY packages/sync-shared/src packages/sync-shared/src
COPY services/sync-server/src services/sync-server/src
COPY services/sync-server/esbuild.config.mjs services/sync-server/esbuild.config.mjs
RUN pnpm --filter @akashic-records/sync-server build

FROM node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb

WORKDIR /app
COPY --from=build /repo/services/sync-server/dist/server.js /app/dist/server.js
# The repository umask can leave copied files unreadable by the runtime user.
RUN chmod -R a+rX,go-w /app

USER 10001:10001
EXPOSE 8090
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:8090/healthz').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"]
CMD ["node", "/app/dist/server.js"]
