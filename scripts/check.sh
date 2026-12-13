#!/usr/bin/env bash
# All Phase 0 gates, in containers: backend tests, plugin typecheck/tests/build/package,
# live contract e2e, compose safety. Exit non-zero on the first failing gate.
set -Eeuo pipefail
ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
step() { printf '\n=== %s ===\n' "$*"; }
step "backend tests";            scripts/test-backend.sh
step "plugin check";             scripts/plugin.sh check
step "live contract e2e";        env -u E2E_SUITES scripts/e2e.sh
step "compose config";           docker compose -f deploy/compose.yaml config -q
( cd deploy/cvms02 && KAPI_TAG=check SYNC_TAG=check docker compose -f compose.yaml config -q )
if [[ -x /srv/bootstrap/scripts/validate-compose.sh ]]; then
  step "cvms02 compose safety"
  ( cd deploy/cvms02 && KAPI_TAG=check SYNC_TAG=check /srv/bootstrap/scripts/validate-compose.sh compose.yaml --prod )
  /srv/bootstrap/scripts/validate-compose.sh deploy/compose.yaml
fi
step "all gates passed"
