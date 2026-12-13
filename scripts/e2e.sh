#!/usr/bin/env bash
# Live contract check: build the backend and sync-server images, start hardened sibling
# containers with v1 device tokens, v2 account sign-in and note sync enabled, then run the
# plugin against them from a container sharing their network namespace. Everything runs in
# containers; credentials travel only as 0600 files.
set -Eeuo pipefail
INVOKING_UID="$(id -u)"
if [[ "$INVOKING_UID" -eq 0 ]]; then
  echo "FAIL: scripts/e2e.sh must be invoked by a non-root user" >&2
  exit 1
fi
ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
cpu_args=()
if [[ -n "${E2E_CPUS:-}" ]]; then
  cpu_args=(--cpus "$E2E_CPUS")
fi
# Accept suite names only. An empty selection must never yield a green run.
if [[ "${E2E_SUITES:-}" == *$'\n'* || "${E2E_SUITES:-}" == *$'\r'* ]]; then
  echo "FAIL: E2E_SUITES must be a single line" >&2
  exit 1
fi
read -r -a suites <<< "${E2E_SUITES-live sharing sync files roots nesting}"
if (( ${#suites[@]} == 0 )); then
  echo "FAIL: E2E_SUITES is empty" >&2
  exit 1
fi
for suite in "${suites[@]}"; do
  case "$suite" in
    live|sharing|sync|files|roots|nesting) ;;
    *) echo "FAIL: unknown E2E suite $suite" >&2; exit 1 ;;
  esac
done
printf 'Live suites: %s\n' "${suites[*]}"
NAME="akashic-e2e-api-$$"
SYNC_NAME="akashic-e2e-sync-$$"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/akashic-e2e.XXXXXX")"
U="$INVOKING_UID:$(id -g)"
cleanup() {
  docker rm -f "$SYNC_NAME" >/dev/null 2>&1 || true
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT
mkdir -p "$WORK/data/mail" "$WORK/service-secrets" "$WORK/plugin-secrets"
mkdir -m 0700 "$WORK/run"

docker build -q -t knowledge-api:e2e "$ROOT/backend" >/dev/null
docker build -q -t akashic-sync-server:e2e -f "$ROOT/services/sync-server/Dockerfile" "$ROOT" >/dev/null
docker build -q -t akashic-records-node -f "$ROOT/tools/node.Dockerfile" "$ROOT/tools" >/dev/null
cli() { docker run "${cpu_args[@]}" --rm --network none --user "$U" -v "$WORK/data":/data knowledge-api:e2e python -m knowledge_api.cli "$@"; }

umask 077
docker run "${cpu_args[@]}" --rm --network none --user "$U" -v "$WORK/service-secrets":/run/secrets \
  knowledge-api:e2e python -m knowledge_api.cli secret init --path /run/secrets/kapi_secret_key >/dev/null
docker run "${cpu_args[@]}" --rm --network none --user "$U" -v "$WORK/service-secrets":/run/secrets \
  knowledge-api:e2e python -m knowledge_api.cli secret init-pass-key --path /run/secrets/kapi_pass_signing_key >/dev/null
INTERNAL_BEARER_HEX="$(od -An -v -tx1 "$WORK/service-secrets/kapi_secret_key" | tr -d ' \n')"
if [[ ! "$INTERNAL_BEARER_HEX" =~ ^[0-9a-f]{64}$ ]]; then
  echo "FAIL: internal bearer did not encode to 64 lowercase hexadecimal characters" >&2
  exit 1
fi
cli tokens create --name e2e-valid 2>/dev/null > "$WORK/plugin-secrets/valid.token"
cli tokens create --name e2e-revoked 2>/dev/null > "$WORK/plugin-secrets/revoked.token"
cli tokens revoke "$(cut -d_ -f2 "$WORK/plugin-secrets/revoked.token")" >/dev/null
cli admin create-owner --email e2e-owner@example.com --name "E2E Owner" >/dev/null

docker run "${cpu_args[@]}" -d --name "$NAME" --user "$U" --read-only --cap-drop ALL --security-opt no-new-privileges:true \
  --health-interval 1s --health-start-period 1s --health-retries 30 \
  -e KAPI_INSTANCE_NAME=e2e -e KAPI_ALLOW_INSECURE_TEST_FEATURES=true \
  -e KAPI_EMAIL_BACKEND=file -e KAPI_EMAIL_FILE_DIR=/data/mail \
  -e KAPI_PUBLIC_URL=http://127.0.0.1:8080 -e KAPI_JOIN_MODE=approval \
  -e KAPI_INTERNAL_SOCKET=/run/akashic/kapi.sock \
  -e KAPI_SYNC_SOCKET=/run/akashic/sync.sock \
  -e KAPI_INTERNAL_SECRET_FILE=/run/secrets/kapi_secret_key \
  -e KAPI_PASS_SIGNING_KEY_FILE=/run/secrets/kapi_pass_signing_key \
  -e KAPI_SYNC_URL=ws://127.0.0.1:8090 \
  -v "$WORK/data":/data \
  -v "$WORK/run":/run/akashic \
  -v "$WORK/service-secrets":/run/secrets:ro knowledge-api:e2e >/dev/null

wait_healthy() {
  local container="$1"
  local label="$2"
  local state
  for _ in $(seq 1 45); do
    state="$(docker inspect -f '{{.State.Health.Status}}' "$container" 2>/dev/null || echo starting)"
    if [[ "$state" == healthy ]]; then
      echo "$label health check: healthy"
      return 0
    fi
    sleep 1
  done
  echo "FAIL: $label health check did not become healthy (last state: $state)" >&2
  docker logs "$container" >&2 || true
  return 1
}

wait_healthy "$NAME" "API"

docker run "${cpu_args[@]}" -d --name "$SYNC_NAME" --network "container:$NAME" --user "$U" \
  --read-only --cap-drop ALL --security-opt no-new-privileges:true \
  --health-interval 1s --health-start-period 1s --health-retries 30 \
  -e SYNC_PORT=8090 -e SYNC_HOST=127.0.0.1 \
  -e SYNC_INTERNAL_SOCKET=/run/akashic/sync.sock \
  -e KAPI_INTERNAL_SOCKET=/run/akashic/kapi.sock \
  -e SYNC_INTERNAL_SECRET_FILE=/run/secrets/kapi_secret_key \
  -v "$WORK/run":/run/akashic \
  -v "$WORK/service-secrets":/run/secrets:ro akashic-sync-server:e2e >/dev/null

wait_healthy "$SYNC_NAME" "sync server"

status=0
run_live_test() {
  docker run "${cpu_args[@]}" --rm --network "container:$NAME" --user "$U" -e HOME=/tmp \
    -e KAPI_E2E_URL=http://127.0.0.1:8080 -e KAPI_E2E_INSTANCE=e2e -e KAPI_E2E_SECRETS_DIR=/secrets \
    -e KAPI_E2E_MAIL_DIR=/mail -e KAPI_E2E_INTERNAL_SOCKET=/run/akashic/kapi.sock \
    -e KAPI_E2E_INTERNAL_SECRET_FILE=/service-secrets/kapi_secret_key \
    -v "$WORK/data/mail":/mail:ro -v "$WORK/run":/run/akashic:ro \
    -v "$WORK/service-secrets":/service-secrets:ro \
    -v "$WORK/plugin-secrets":/secrets:ro -v "$ROOT":/repo -w /repo/plugins/core akashic-records-node \
    node_modules/.bin/vitest run "$1" || status=$?
}
for suite in "${suites[@]}"; do
  # Reset in-memory sign-in limits and the relay's network namespace before each
  # standalone proof, including when a filtered run starts at sharing or nesting.
  if [[ "$suite" != live ]]; then
    docker restart "$NAME" >/dev/null
    wait_healthy "$NAME" "API before $suite"
    docker restart "$SYNC_NAME" >/dev/null
    wait_healthy "$SYNC_NAME" "sync server before $suite"
  fi
  run_live_test "tests/e2e/$suite.test.ts"
done

docker logs "$NAME" > "$WORK/api.log" 2>&1
docker logs "$SYNC_NAME" > "$WORK/sync.log" 2>&1
LOG_PATTERN='kapi_[0-9a-f]{12}_[A-Za-z0-9_-]{43}|(kat|krt|kws|kfl|kin)_[0-9a-f]{16}_[A-Za-z0-9_-]{43}|eyJ[A-Za-z0-9_-]{8,}\.eyJ|Bearer |code[^0-9]{0,32}[0-9]{6}'
LOG_CANARIES=(
  'invite responses match and the friend accepts into an empty vault'
  "concurrent edits converge and the owner's cursor label uses the friend's display name"
  'downgrade mid-edit rejects the late edit, rescues it, and reconnects read-only'
  "removal closes the friend's shared-vault connections within five seconds and trashes shared files"
  "the friend's own vault keeps syncing throughout shared-vault kicks"
  'downgrade mid-edit discards the late edit and reconnects read-only'
  "removal closes the friend's shared-vault connections within five seconds and permanently removes shared files"
  'downgrade mid-edit discards the late edit, announces once and reconnects read-only'
  'removal closes shared connections within five seconds and permanently deletes tracked files'
  'live sharing of part of an Akashic folder on four devices'
  'failed relocation keeps the directly granted sub-folder until retry'
  'removing C from a note removes the invited image with one notice'
  'Leave waits for the last upload and stores relay-acknowledged note text before 204'
  'offline recipient cleans up before sending on reconnect'
  "Leave on one device discards another offline device's pending edit on reconnect"
  'E2E Nesting Friend D'
  'ARLeave-3d4e'
  'AROffline-4e5f'
  'AROtherDevice-5f60'
  'ARPending-6071.md'
  'ARPending-7182.bin'
  'AR_PENDING_BASE_8293'
  'AR_LEAVE_EDIT_93a4'
  'AR_OFFLINE_EDIT_a4b5'
  'e2e-owner@example.com'
  'e2e-member@example.com'
  'sharing-unknown@example.com'
  'E2E Owner'
  'e2e-member'
  'AR Sharing Vault 6d91'
  'AR Friend Vault 2c47'
  'ARSharingNote-6d91.md'
  'ARFriendNote-2c47.md'
  'AR_SHARING_INITIAL_6d91'
  'AR_SHARING_OWNER_EDIT_31af'
  'AR_SHARING_FRIEND_EDIT_b802'
  'AR_SHARING_LATE_EDIT_9e44'
  'AR_SHARING_READ_ONLY_PROBE_c3d8'
  'AR_SHARING_OWNER_AFTER_DOWNGRADE_e15a'
  'AR_FRIEND_OWN_BASE_24e0'
  'Forged sharing label'
  'E2E Sharing Owner'
  'E2E Sharing Friend'
  'AR_FRIEND_OWN_AFTER_INVITE_a137'
  'AR_FRIEND_OWN_AFTER_CONVERGENCE_01cc'
  'AR_FRIEND_OWN_AFTER_DOWNGRADE_7d20'
  'AR_FRIEND_OWN_AFTER_REMOVAL_5f31'
  'AR_FRIEND_OWN_FINAL_842a'
  'ARLogCanaryNote-7f3a.md'
  'ARLogCanaryFolder-8b4c'
  'ARLogCanaryFolder-8b4c/ARLogCanaryNote-7f3a.md'
  'AR_LOG_CANARY_TEXT_91d5_live_note'
  'ARLogCanaryAttachment-5c2d.png'
  'ARLogCanaryMedia-4a1e'
  'ARLogCanaryMedia-4a1e/ARLogCanaryAttachment-5c2d.png'
  'AR_LOG_CANARY_FILE_BYTES_2e6f'
  'mobile-placeholder.mp4'
  'mobile-open.mp4'
  'placeholder-tree.bin'
  'placeholder-renamed.bin'
  'filled-placeholder.bin'
  'thumbnail-prefetch.png'
  'remote-placeholder-delete.bin'
  'preview-desktop-before-piece.png'
  'preview-mobile-at-commit.bin'
  'preview-delete-mid-upload.bin'
  'preview-dedup-seed.bin'
  'preview-deduplicated-thumbnail.png'
  'preview-beta2-thumbnail.png'
  'E2E Roots Device A'
  'E2E Roots Device B'
  'ARLiveRoot-12a4'
  'ARLiveParent-23b5'
  'ARLiveParent-23b5/ARLiveRoot-12a4'
  'ARLiveNote-34c6.md'
  'AR_LIVE_NOTE_TEXT_45d7'
  'ARLocalSibling-56e8.md'
  'AR_LOCAL_SIBLING_TEXT_ef71'
  'ARLocalOnly-67f9'
  'ARPrivateNote-780a.md'
  'AR_PRIVATE_NOTE_TEXT_f082'
  'AR_PRIVATE_NOTE_EDIT_0193'
  'ARStillSyncing-12a5.md'
  'AR_STILL_SYNCING_TEXT_23b6'
  'ARMovedParent-891b'
  'ARSocketRoot-One-34c7'
  'ARSocketRoot-Two-45d8'
  'ARSocketRoot-Three-56e9'
  'ARLargeTransfer-9a2c.bin'
  'AR_LIVE_MIDDLE_34c8'
  'AR_LEFT_45d9'
  'AR_RIGHT_56ea'
  'ARMigratedFile-ab3d.bin'
  'ARAfterMigration-bc4e.md'
  'AR_AFTER_MIGRATION_TEXT_ef61'
  'AROldFolder-cd5f'
  'AROldFile-de60.md'
  'AROldClientNote-f071.md'
  'nesting-unknown@example.com'
  'E2E Nesting Device A'
  'E2E Nesting Device B'
  'E2E Nesting Friend C'
  'ARNestOuter-1a2b'
  'ARNestShared-2c3d'
  'ARNestNote-3e4f.md'
  'AR_NEST_NOTE_TEXT_4a5b'
  'ARNestFile-5c6d.bin'
  'AR_NEST_OWNER_EDIT_6e7f'
  'AR_NEST_FRIEND_EDIT_7a8b'
  'ARNestTyping-8c9d'
  'ARNestTyped-9eaf.md'
  'AR_NEST_TYPED_BASE_a1b2'
  'AR_NEST_BEFORE_b3c4'
  'AR_NEST_DURING_c5d6'
  'AR_NEST_AFTER_d7e8'
  'ARNestRename-e9fa'
  'ARNestOld-f1a2.md'
  'ARNestRenamed-a3b4.md'
  'AR_NEST_RENAME_TEXT_b5c6'
  'ARNestEmbed-c7d8.md'
  'ARNestImage-d9ea.png'
  'AR_NEST_EMBED_TEXT_ebfc'
  'ARNestDeleted-fd0e'
  'ARNestDeletedNote-0f1a.md'
  'AR_NEST_DELETED_TEXT_1b2c'
)
scan_log() {
  if grep -qiE "$LOG_PATTERN" "$1" || grep -qF "$INTERNAL_BEARER_HEX" "$1"; then
    return 1
  fi
  local canary
  for canary in "${LOG_CANARIES[@]}"; do
    if grep -qF "$canary" "$1"; then
      return 1
    fi
  done
  return 0
}

cp "$WORK/api.log" "$WORK/code-log-mutation.log"
printf '%s\n' '{"event":"mutation code 123456"}' >> "$WORK/code-log-mutation.log"
if scan_log "$WORK/code-log-mutation.log"; then
  echo "FAIL: log mutation check accepted an injected email code" >&2
  status=1
else
  echo "log mutation check: injected email code rejected"
fi

cp "$WORK/sync.log" "$WORK/pass-log-mutation.log"
printf '%s\n' '{"event":"mutation pass eyJabcdefgh.eyJ"}' >> "$WORK/pass-log-mutation.log"
if scan_log "$WORK/pass-log-mutation.log"; then
  echo "FAIL: log mutation check accepted an injected sync pass" >&2
  status=1
else
  echo "log mutation check: injected sync pass rejected"
fi

cp "$WORK/api.log" "$WORK/internal-bearer-log-mutation.log"
printf '%s\n' "$INTERNAL_BEARER_HEX" >> "$WORK/internal-bearer-log-mutation.log"
if scan_log "$WORK/internal-bearer-log-mutation.log"; then
  echo "FAIL: log mutation check accepted an injected internal bearer" >&2
  status=1
else
  echo "log mutation check: injected internal bearer rejected"
fi

canary_index=0
for canary in "${LOG_CANARIES[@]}"; do
  canary_index=$((canary_index + 1))
  mutation_log="$WORK/canary-$canary_index-log-mutation.log"
  cp "$WORK/sync.log" "$mutation_log"
  printf '%s\n' "$canary" >> "$mutation_log"
  if scan_log "$mutation_log"; then
    echo "FAIL: log mutation check accepted injected fixed-string canary $canary_index" >&2
    status=1
  else
    echo "log mutation check: injected fixed-string canary $canary_index rejected"
  fi
done

for log in api sync; do
  if ! scan_log "$WORK/$log.log"; then
    echo "FAIL: token material found in $log logs" >&2
    status=1
  else
    echo "$log log check: no token material"
  fi
done
if [[ "$status" -ne 0 || "${E2E_VERBOSE:-0}" == 1 ]]; then
  echo "--- API log (last 60 lines) ---"
  tail -n 60 "$WORK/api.log"
  echo "--- sync-server log (last 60 lines) ---"
  tail -n 60 "$WORK/sync.log"
fi
exit "$status"
