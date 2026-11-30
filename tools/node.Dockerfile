# Tooling image for the TypeScript workspace (build, typecheck, tests). Never runs on the host.
FROM node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb
RUN npm install -g pnpm@12.23.0 && pnpm --version
