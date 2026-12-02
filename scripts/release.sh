#!/usr/bin/env bash
# Cut a stable directory release, or a metadata-preserving BRAT beta release.
# GitHub Actions (.github/workflows/release.yml) builds the release from the tag.
#
#   scripts/release.sh 0.1.1            (x.y.z only; must be newer than manifest.json's version)
#   scripts/release.sh --beta 0.2.0-beta.1
set -Eeuo pipefail
ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

usage() {
  echo "usage: $0 <x.y.z> | $0 --beta <x.y.z-beta.N>" >&2
  exit 2
}

compare_triplets() {
  local left="$1" right="$2" index left_number right_number
  local -a left_parts right_parts
  IFS=. read -r -a left_parts <<<"$left"
  IFS=. read -r -a right_parts <<<"$right"
  for index in 0 1 2; do
    left_number=$((10#${left_parts[$index]}))
    right_number=$((10#${right_parts[$index]}))
    if ((left_number > right_number)); then echo 1; return; fi
    if ((left_number < right_number)); then echo -1; return; fi
  done
  echo 0
}

beta_newer_than_beta() {
  local left="$1" right="$2" core_order
  core_order="$(compare_triplets "${left%%-beta.*}" "${right%%-beta.*}")"
  ((core_order > 0)) && return 0
  ((core_order < 0)) && return 1
  ((10#${left##*.} > 10#${right##*.}))
}

verify_release_assets() {
  local asset
  for asset in main.js manifest.json styles.css THIRD_PARTY_NOTICES.md SHA256SUMS; do
    [[ -f "plugins/core/dist/akashic-records/$asset" ]] || {
      echo "release: packaged asset missing: $asset" >&2
      exit 1
    }
  done
}

DRY_RUN=false
if [[ "${1:-}" == --dry-run ]]; then
  DRY_RUN=true
  shift
fi

if [[ "${1:-}" == --beta ]]; then
  shift
  [[ $# -eq 1 ]] || usage
  NEW="$1"
  [[ "$NEW" =~ ^[0-9]+\.[0-9]+\.[0-9]+-beta\.[0-9]+$ ]] || {
    echo "release: beta version must match x.y.z-beta.N" >&2
    exit 2
  }
  OLD="$(sed -n 's/^ *"version": "\([0-9.]*\)",*$/\1/p' manifest.json)"
  [[ "$(compare_triplets "${NEW%%-beta.*}" "$OLD")" -gt 0 ]] || {
    echo "release: $NEW is not newer than manifest version $OLD" >&2
    exit 1
  }
  while IFS= read -r existing; do
    [[ "$existing" =~ ^[0-9]+\.[0-9]+\.[0-9]+-beta\.[0-9]+$ ]] || continue
    beta_newer_than_beta "$NEW" "$existing" || {
      echo "release: $NEW is not newer than existing beta $existing" >&2
      exit 1
    }
  done < <(git tag --list '*-beta.*')
  git rev-parse -q --verify "refs/tags/$NEW" >/dev/null && {
    echo "release: tag $NEW exists" >&2
    exit 1
  }
  if [[ "$DRY_RUN" == true ]]; then
    echo "release: beta $NEW validation passed (dry-run; no check, tag or push)"
    exit 0
  fi
  [[ -z "$(git status --porcelain)" ]] || { echo "release: working tree is dirty" >&2; exit 1; }
  BRANCH="$(git rev-parse --abbrev-ref HEAD)"
  [[ "$BRANCH" != HEAD ]] || { echo "release: beta requires a branch (not detached HEAD)" >&2; exit 1; }
  AKASHIC_RELEASE_VERSION="$NEW" scripts/plugin.sh check
  verify_release_assets
  git tag -a "$NEW" -m "Akashic Records $NEW"
  git push -q origin "$BRANCH" "refs/tags/$NEW"
  echo "release: pushed beta $NEW from $BRANCH; GitHub Actions builds the BRAT pre-release: https://github.com/ChronoVortex07/akashic-records/actions"
  exit 0
fi

[[ "$DRY_RUN" == false && $# -eq 1 ]] || usage
NEW="$1"
[[ "$NEW" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || usage
[[ -z "$(git status --porcelain)" ]] || { echo "release: working tree is dirty" >&2; exit 1; }
[[ "$(git rev-parse --abbrev-ref HEAD)" == main ]] || { echo "release: not on main" >&2; exit 1; }
git rev-parse -q --verify "refs/tags/$NEW" >/dev/null && { echo "release: tag $NEW exists" >&2; exit 1; }
OLD="$(sed -n 's/^ *"version": "\([0-9.]*\)",*$/\1/p' manifest.json)"
MIN="$(sed -n 's/^ *"minAppVersion": "\([0-9.]*\)",*$/\1/p' manifest.json)"
[[ "$(printf '%s\n%s\n' "$OLD" "$NEW" | sort -V | tail -1)" == "$NEW" && "$OLD" != "$NEW" ]] || { echo "release: $NEW is not newer than $OLD" >&2; exit 1; }

# manifest.json + plugins/core/package.json carry the version; versions.json maps it to minAppVersion.
sed -i "s/^\(  \"version\": \)\"$OLD\"/\1\"$NEW\"/" manifest.json plugins/core/package.json
python3 - "$NEW" "$MIN" <<'PY'
import json, sys
new, minimum = sys.argv[1], sys.argv[2]
versions = json.load(open("versions.json"))
versions[new] = minimum
json.dump(versions, open("versions.json", "w"), indent=2)
open("versions.json", "a").write("\n")
PY
scripts/plugin.sh check
verify_release_assets
git add manifest.json versions.json plugins/core/package.json
git commit -q -m "Release $NEW"
git tag -a "$NEW" -m "Akashic Records $NEW"
git push -q origin main "refs/tags/$NEW"
echo "release: pushed $NEW; GitHub Actions builds it: https://github.com/ChronoVortex07/akashic-records/actions"
