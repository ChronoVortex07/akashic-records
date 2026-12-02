#!/usr/bin/env bash
# Live contract check: build the backend image, start it with v1 device tokens and v2 account
# sign-in enabled, then run the plugin against it from a container sharing its network
# namespace. Everything runs in containers; v1 tokens travel only as 0600 files.
set -Eeuo pipefail
ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
NAME="akashic-e2e-api-$$"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/akashic-e2e.XXXXXX")"
U="$(id -u):$(id -g)"
cleanup() { docker rm -f "$NAME" >/dev/null 2>&1 || true; rm -rf "$WORK"; }
trap cleanup EXIT
mkdir -p "$WORK/data/mail" "$WORK/service-secrets" "$WORK/plugin-secrets"

docker build -q -t knowledge-api:e2e "$ROOT/backend" >/dev/null
docker build -q -t akashic-records-node -f "$ROOT/tools/node.Dockerfile" "$ROOT/tools" >/dev/null
cli() { docker run --rm --network none --user "$U" -v "$WORK/data":/data knowledge-api:e2e python -m knowledge_api.cli "$@"; }

umask 077
docker run --rm --network none --user "$U" -v "$WORK/service-secrets":/run/secrets \
  knowledge-api:e2e python -m knowledge_api.cli secret init --path /run/secrets/kapi_secret_key >/dev/null
cli tokens create --name e2e-valid 2>/dev/null > "$WORK/plugin-secrets/valid.token"
cli tokens create --name e2e-revoked 2>/dev/null > "$WORK/plugin-secrets/revoked.token"
cli tokens revoke "$(cut -d_ -f2 "$WORK/plugin-secrets/revoked.token")" >/dev/null
cli admin create-owner --email e2e-owner@example.com --name "E2E Owner" >/dev/null

docker run -d --name "$NAME" --user "$U" --read-only --cap-drop ALL --security-opt no-new-privileges:true \
  -e KAPI_INSTANCE_NAME=e2e -e KAPI_ALLOW_INSECURE_TEST_FEATURES=true \
  -e KAPI_EMAIL_BACKEND=file -e KAPI_EMAIL_FILE_DIR=/data/mail \
  -e KAPI_PUBLIC_URL=http://127.0.0.1:8080 -e KAPI_JOIN_MODE=approval \
  -v "$WORK/data":/data \
  -v "$WORK/service-secrets":/run/secrets:ro knowledge-api:e2e >/dev/null
for _ in $(seq 1 30); do
  state="$(docker inspect -f '{{.State.Health.Status}}' "$NAME" 2>/dev/null || echo starting)"
  [[ "$state" == healthy ]] && break
  docker exec "$NAME" python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8080/healthz', timeout=1)" >/dev/null 2>&1 && break
  sleep 1
done

status=0
docker run --rm --network "container:$NAME" --user "$U" -e HOME=/tmp \
  -e KAPI_E2E_URL=http://127.0.0.1:8080 -e KAPI_E2E_INSTANCE=e2e -e KAPI_E2E_SECRETS_DIR=/secrets \
  -e KAPI_E2E_MAIL_DIR=/mail -v "$WORK/data/mail":/mail:ro \
  -v "$WORK/plugin-secrets":/secrets:ro -v "$ROOT":/repo -w /repo/plugins/core akashic-records-node \
  node_modules/.bin/vitest run tests/e2e || status=$?

echo "--- server log (JSON lines; must contain no token material) ---"
docker logs "$NAME" > "$WORK/server.log" 2>&1
tail -n 60 "$WORK/server.log"
LOG_PATTERN='kapi_[0-9a-f]{12}_[A-Za-z0-9_-]{43}|(kat|krt|kws|kfl|kin)_[0-9a-f]{16}_[A-Za-z0-9_-]{43}|Bearer |code[^0-9]{0,32}[0-9]{6}'
scan_log() { ! grep -qiE "$LOG_PATTERN" "$1"; }

cp "$WORK/server.log" "$WORK/server-log-mutation.log"
printf '%s\n' '{"event":"mutation code 123456"}' >> "$WORK/server-log-mutation.log"
if scan_log "$WORK/server-log-mutation.log"; then
  echo "FAIL: server log mutation check accepted injected token material" >&2
  status=1
else
  echo "server log mutation check: injected token material rejected"
fi

if ! scan_log "$WORK/server.log"; then
  echo "FAIL: token material found in server logs" >&2; status=1
else
  echo "server log check: no token material"
fi
exit "$status"
