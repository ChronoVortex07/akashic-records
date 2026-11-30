#!/usr/bin/env bash
# Build, sign and publish a Learning Suite Core release to the self-hosted update channel.
#
#   scripts/release.sh                      check + stamped build + sign + publish (clean tree required)
#   scripts/release.sh --yank <release-id> "<reason>"   withdraw a release (the previous one becomes current)
#   scripts/release.sh --keygen             create the signing key (once per server)
#   scripts/release.sh --github             as the first form, then mirror it to GitHub (zip + setup guide link;
#                                           the commit must already be pushed)
#
# Environment (defaults are the cvms02 layout):
#   LS_RELEASES_DIR   publish dir, mounted read-only into the API as /data/releases
#   LS_RELEASE_KEY    private signing key (0600, outside the repo and never inside the API container)
#   LS_RELEASE_PUB    public key compiled into the plugin (committed)
#   LS_ALLOW_DIRTY=1  allow an uncommitted tree (commit recorded as <sha>-dirty; for tests only)
#   LS_SKIP_CHECK=1   skip the full check (when scripts/check.sh just ran)
set -Eeuo pipefail
GITHUB=0
ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
OUT="${LS_RELEASES_DIR:-/srv/prod/data/learning-suite/releases}"
KEY="${LS_RELEASE_KEY:-/srv/infra/learning-suite/release-signing.key}"
PUB="${LS_RELEASE_PUB:-$ROOT/plugins/core/release-signing.pub.pem}"
U="$(id -u):$(id -g)"

docker build -q -t learning-suite-node -f "$ROOT/tools/node.Dockerfile" "$ROOT/tools" >/dev/null
node_in() {  # node_in <extra docker args...> -- <command...>
  local extra=()
  while [[ "$1" != "--" ]]; do extra+=("$1"); shift; done
  shift
  docker run --rm --network none --user "$U" -e HOME=/tmp -v "$ROOT":/repo -w /repo "${extra[@]}" learning-suite-node "$@"
}
manifest_field() { node_in -- node -p "require('./plugins/core/manifest.json').$1"; }

case "${1:-}" in
  --keygen)
    mkdir -p "$(dirname "$KEY")" && chmod 700 "$(dirname "$KEY")"
    node_in -v "$(dirname "$KEY")":/keys -v "$(dirname "$PUB")":/pub -- \
      node tools/release.mjs keygen --key "/keys/$(basename "$KEY")" --pub "/pub/$(basename "$PUB")"
    exit 0 ;;
  --yank)
    [[ $# -eq 3 ]] || { echo "usage: $0 --yank <release-id> <reason>" >&2; exit 2; }
    node_in -v "$OUT":/releases -- node tools/release.mjs yank --out /releases \
      --plugin-id "$(manifest_field id)" --release-id "$2" --reason "$3"
    exit 0 ;;
  --github) GITHUB=1 ;;
  "") ;;
  *) echo "unknown argument: $1" >&2; exit 2 ;;
esac

[[ -r "$KEY" ]] || { echo "release: signing key $KEY not readable (run --keygen once)" >&2; exit 1; }
[[ -r "$PUB" ]] || { echo "release: public key $PUB missing" >&2; exit 1; }
COMMIT="$(git -C "$ROOT" rev-parse HEAD)"
if [[ -n "$(git -C "$ROOT" status --porcelain)" ]]; then
  [[ "${LS_ALLOW_DIRTY:-}" == 1 ]] || { echo "release: working tree is dirty; commit first" >&2; exit 1; }
  COMMIT="$COMMIT-dirty"
fi
mkdir -p "$OUT"
PLUGIN_ID="$(manifest_field id)"; VERSION="$(manifest_field version)"; MIN_APP="$(manifest_field minAppVersion)"
SEQ="$(node_in -v "$OUT":/releases -- node tools/release.mjs next-seq --out /releases --plugin-id "$PLUGIN_ID")"
RELEASE_ID="$VERSION-b$SEQ"

[[ "${LS_SKIP_CHECK:-}" == 1 ]] || "$ROOT/scripts/plugin.sh" check

# Stamped build: the bundle knows its own release id, so it can tell whether it is current.
STAMP="{\"release_id\":\"$RELEASE_ID\",\"seq\":$SEQ,\"commit\":\"$COMMIT\"}"
node_in -e LS_RELEASE="$STAMP" -e LS_RELEASE_PUB_FILE=/pub/key.pem -v "$PUB":/pub/key.pem:ro -w /repo/plugins/core -- \
  sh -ec 'node esbuild.config.mjs production && node scripts/check-package.mjs'

node_in -v "$OUT":/releases -v "$KEY":/keys/release.key:ro -v "$PUB":/pub/key.pem:ro -- \
  node tools/release.mjs publish --dist plugins/core/dist/"$PLUGIN_ID" --out /releases \
    --key /keys/release.key --pub /pub/key.pem --plugin-id "$PLUGIN_ID" --version "$VERSION" \
    --seq "$SEQ" --commit "$COMMIT" --min-app "$MIN_APP"
echo "release: $PLUGIN_ID $RELEASE_ID published to $OUT/$PLUGIN_ID/$RELEASE_ID"
if [[ "$GITHUB" == 1 ]]; then LS_RELEASES_DIR="$OUT" "$ROOT/scripts/github-release.sh" "$RELEASE_ID"; fi
