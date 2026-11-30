#!/usr/bin/env bash
# Run the backend test suite in a container (never on the host). Repo is mounted read-only.
# Usage: scripts/test-backend.sh [pytest args...]
set -Eeuo pipefail
ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
docker build -q --target test -t akashic-records-backend-test "$ROOT/backend" >/dev/null
exec docker run --rm --network none --user "$(id -u):$(id -g)" -e HOME=/tmp -e PYTHONDONTWRITEBYTECODE=1 \
  -v "$ROOT":/repo:ro -w /repo/backend akashic-records-backend-test \
  python -m pytest -p no:cacheprovider "$@"
