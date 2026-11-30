#!/usr/bin/env bash
# Cut a release: bump the version everywhere it lives, run every check, commit, tag and push.
# GitHub Actions (.github/workflows/release.yml) then builds the release from the tag; the Obsidian
# community directory, BRAT and manual installs all take their files from that GitHub release.
#
#   scripts/release.sh 0.1.1            (x.y.z only; must be newer than manifest.json's version)
set -Eeuo pipefail
ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
NEW="${1:-}"
[[ "$NEW" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "usage: $0 <x.y.z>" >&2; exit 2; }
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
git add manifest.json versions.json plugins/core/package.json
git commit -q -m "Release $NEW"
git tag -a "$NEW" -m "Akashic Records $NEW"
git push -q origin main "refs/tags/$NEW"
echo "release: pushed $NEW; GitHub Actions builds it: https://github.com/ChronoVortex07/akashic-records/actions"
