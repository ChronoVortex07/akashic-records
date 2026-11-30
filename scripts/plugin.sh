#!/usr/bin/env bash
# Run a pnpm command for the TypeScript workspace inside the tooling container (never on the host).
# Usage: scripts/plugin.sh install | scripts/plugin.sh check | scripts/plugin.sh <pnpm args...>
#   check = install (frozen lockfile) + lint (Obsidian rules) + typecheck + test + build/package
set -Eeuo pipefail
ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
docker build -q -t akashic-records-node -f "$ROOT/tools/node.Dockerfile" "$ROOT/tools" >/dev/null
run() {
  docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp -e CI=1 ${DOCKER_EXTRA:-} \
    -v "$ROOT":/repo -w /repo akashic-records-node "$@"
}
case "${1:-}" in
  install) shift; run pnpm install --store-dir /repo/.pnpm-store "$@" ;;
  check)
    run sh -ec 'pnpm install --frozen-lockfile --store-dir /repo/.pnpm-store
                pnpm run lint && pnpm -r typecheck && pnpm -r test && pnpm -r build' ;;
  *) run pnpm "$@" ;;
esac
