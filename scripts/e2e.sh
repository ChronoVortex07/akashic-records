#!/usr/bin/env bash
# Live contract check: build the backend image, start it with two device tokens (one valid,
# one revoked), and run the plugin's ConnectionService against it from a container sharing
# its network namespace. Everything runs in containers; tokens travel only as 0600 files.
set -Eeuo pipefail
ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
NAME="ls-e2e-api-$$"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/ls-e2e.XXXXXX")"
U="$(id -u):$(id -g)"
cleanup() { docker rm -f "$NAME" >/dev/null 2>&1 || true; rm -rf "$WORK"; }
trap cleanup EXIT

docker build -q -t knowledge-api:e2e "$ROOT/backend" >/dev/null
docker build -q -t learning-suite-node -f "$ROOT/tools/node.Dockerfile" "$ROOT/tools" >/dev/null
cli() { docker run --rm --network none --user "$U" -v "$WORK":/data knowledge-api:e2e python -m knowledge_api.cli "$@"; }

umask 077
cli tokens create --name e2e-valid 2>/dev/null > "$WORK/valid.token"
cli tokens create --name e2e-revoked 2>/dev/null > "$WORK/revoked.token"
cli tokens revoke "$(cut -d_ -f2 "$WORK/revoked.token")" >/dev/null

# Release channel: sign with a THROWAWAY key, publish b1 and b2, yank b2 -> current must be b1.
# The already-built dist is published as is (it embeds the real public key; the live test
# injects the throwaway one), so no artifact is ever built with the test key.
[[ -f "$ROOT/plugins/core/dist/learning-suite-core/main.js" ]] || "$ROOT/scripts/plugin.sh" check >/dev/null
COMMIT="$(git -C "$ROOT" rev-parse HEAD)"; [[ -z "$(git -C "$ROOT" status --porcelain)" ]] || COMMIT="$COMMIT-dirty"
rel() { docker run --rm --network none --user "$U" -e HOME=/tmp -v "$ROOT":/repo -v "$WORK":/work -w /repo learning-suite-node node tools/release.mjs "$@"; }
rel keygen --key /work/release.key --pub /work/release.pub >/dev/null
for seq in 1 2; do
  rel publish --dist plugins/core/dist/learning-suite-core --out /work/releases --key /work/release.key --pub /work/release.pub \
    --plugin-id learning-suite-core --version 0.1.0 --seq "$seq" --commit "$COMMIT" --min-app 1.11.4 >/dev/null
done
rel yank --out /work/releases --plugin-id learning-suite-core --release-id 0.1.0-b2 --reason "e2e withdrawal" >/dev/null

docker run -d --name "$NAME" --user "$U" --read-only --cap-drop ALL --security-opt no-new-privileges:true \
  -e KAPI_INSTANCE_NAME=e2e -v "$WORK":/data:ro knowledge-api:e2e >/dev/null
for _ in $(seq 1 30); do
  state="$(docker inspect -f '{{.State.Health.Status}}' "$NAME" 2>/dev/null || echo starting)"
  [[ "$state" == healthy ]] && break
  docker exec "$NAME" python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8080/healthz', timeout=1)" >/dev/null 2>&1 && break
  sleep 1
done

status=0
docker run --rm --network "container:$NAME" --user "$U" -e HOME=/tmp \
  -e KAPI_E2E_URL=http://127.0.0.1:8080 -e KAPI_E2E_INSTANCE=e2e -e KAPI_E2E_SECRETS_DIR=/secrets \
  -v "$WORK":/secrets:ro -v "$ROOT":/repo -w /repo/plugins/core learning-suite-node \
  node_modules/.bin/vitest run tests/e2e || status=$?

echo "--- server log (JSON lines; must contain no token material) ---"
docker logs "$NAME" 2>&1 | tail -n 40
if docker logs "$NAME" 2>&1 | grep -qE 'kapi_[0-9a-f]{12}_[A-Za-z0-9_-]{43}|Bearer '; then
  echo "FAIL: token material found in server logs" >&2; status=1
else
  echo "server log check: no token material"
fi
exit "$status"
