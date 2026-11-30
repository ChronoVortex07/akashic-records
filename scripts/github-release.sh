#!/usr/bin/env bash
# Mirror a published (signed) plugin release to GitHub as a downloadable zip.
#
#   scripts/github-release.sh [<release-id>]     default: the current (highest-seq, unyanked) release
#
# Creates/updates the GitHub release `core-<release-id>` at the commit the release was built from,
# with assets: learning-suite-core-<release-id>.zip (folder to drop into .obsidian/plugins/ + INSTALL.txt),
# the three plugin files individually, and SHA256SUMS. The files are byte-identical to the signed
# release on the server, so a manual install is the same build the update channel serves.
set -Eeuo pipefail
ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
OUT="${LS_RELEASES_DIR:-/srv/prod/data/learning-suite/releases}"
PLUGIN_ID=learning-suite-core
REPO="${LS_GITHUB_REPO:-ChronoVortex07/learning-suite}"
GUIDE_URL="https://github.com/$REPO/blob/main/docs/setup-guide.md"

RELEASE_ID="${1:-}"
if [[ -z "$RELEASE_ID" ]]; then
  RELEASE_ID="$(for d in "$OUT/$PLUGIN_ID"/*/; do [[ -e "$d/YANKED" || ! -f "$d/release.json" ]] && continue
    printf '%s %s\n' "$(sed -n 's/^ *"seq": \([0-9]*\),*$/\1/p' "$d/release.json")" "$(basename "$d")"; done | sort -n | tail -1 | cut -d' ' -f2)"
fi
[[ "$RELEASE_ID" =~ ^[0-9]+\.[0-9]+\.[0-9]+-b[0-9]+$ ]] || { echo "github-release: no valid release id" >&2; exit 1; }
SRC="$OUT/$PLUGIN_ID/$RELEASE_ID"
[[ -f "$SRC/release.json" && ! -e "$SRC/YANKED" ]] || { echo "github-release: $SRC is not a published, unyanked release" >&2; exit 1; }
COMMIT="$(sed -n 's/^ *"commit": "\([0-9a-f]\{40\}\)",*$/\1/p' "$SRC/release.json")"
[[ -n "$COMMIT" ]] || { echo "github-release: release was built from a dirty tree; not mirroring it" >&2; exit 1; }
git -C "$ROOT" fetch -q origin
git -C "$ROOT" merge-base --is-ancestor "$COMMIT" origin/main || { echo "github-release: commit $COMMIT is not on origin/main; push first" >&2; exit 1; }

STAGE="$(mktemp -d "${TMPDIR:-/tmp}/ls-ghrel.XXXXXX")"; trap 'rm -rf "$STAGE"' EXIT
mkdir -p "$STAGE/zip/$PLUGIN_ID"
cp "$SRC"/{manifest.json,main.js,styles.css} "$STAGE/zip/$PLUGIN_ID/"
cat > "$STAGE/zip/INSTALL.txt" <<EOF
Learning Suite Core $RELEASE_ID

1. Move the folder "$PLUGIN_ID" into your vault's plugin folder:
     <your vault>/.obsidian/plugins/$PLUGIN_ID/
   (it must contain manifest.json, main.js and styles.css directly).
2. Obsidian -> Settings -> Community plugins -> turn them on if asked -> reload -> enable "Learning Suite Core".
3. Settings -> Learning Suite Core: service URL, this device's access token, then "Test connection".

Later builds arrive by themselves (a notice with an Install button on startup).
Full guide, including iPad/iPhone: $GUIDE_URL
EOF
( cd "$STAGE/zip" && chmod -R a+rX . && zip -q -X -r "$STAGE/$PLUGIN_ID-$RELEASE_ID.zip" "$PLUGIN_ID" INSTALL.txt )
cp "$SRC"/{manifest.json,main.js,styles.css} "$STAGE/"
( cd "$STAGE" && sha256sum "$PLUGIN_ID-$RELEASE_ID.zip" manifest.json main.js styles.css > SHA256SUMS )

TAG="core-$RELEASE_ID"
NOTES="$STAGE/notes.md"
cat > "$NOTES" <<EOF
**Learning Suite Core $RELEASE_ID** (built from \`${COMMIT:0:12}\`, the same signed build the update channel serves).

**First install:** download \`$PLUGIN_ID-$RELEASE_ID.zip\`, then follow the **[setup guide]($GUIDE_URL)**.
In short: put the \`$PLUGIN_ID\` folder into \`<vault>/.obsidian/plugins/\`, enable it, set the service URL and
this device's token, and click *Test connection*. After that, new builds arrive inside Obsidian.

iPad/iPhone can't open \`.obsidian\` in the Files app; the guide covers installing through vault sync.

Checksums: \`SHA256SUMS\`. Requires Obsidian 1.11.4 or newer.
EOF
ASSETS=("$STAGE/$PLUGIN_ID-$RELEASE_ID.zip" "$STAGE/manifest.json" "$STAGE/main.js" "$STAGE/styles.css" "$STAGE/SHA256SUMS")
if gh release view "$TAG" -R "$REPO" >/dev/null 2>&1; then
  gh release upload "$TAG" -R "$REPO" --clobber "${ASSETS[@]}"
  gh release edit "$TAG" -R "$REPO" --notes-file "$NOTES" >/dev/null
else
  gh release create "$TAG" -R "$REPO" --target "$COMMIT" --prerelease \
    --title "Learning Suite Core $RELEASE_ID" --notes-file "$NOTES" "${ASSETS[@]}"
fi
echo "github-release: $TAG -> https://github.com/$REPO/releases/tag/$TAG"
