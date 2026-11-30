"""Signed plugin releases, served read-only.

Layout (written only by scripts/release.sh on the host, never by the server):

  <releases_dir>/<plugin_id>/<release_id>/release.json       signed metadata (file hashes, seq, commit)
  <releases_dir>/<plugin_id>/<release_id>/release.json.sig   base64 ECDSA P-256/SHA-256 (IEEE P1363) signature
  <releases_dir>/<plugin_id>/<release_id>/{manifest.json,main.js,styles.css}
  <releases_dir>/<plugin_id>/<release_id>/YANKED             optional: withdrawn, never served

The server never holds the signing key and does not verify signatures: clients verify against
a public key compiled into the plugin, so a compromised API cannot push code. The server only
picks the current release (highest ``seq`` that is not yanked) and serves bytes verbatim.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass
from pathlib import Path

PLUGIN_ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,63}$")
RELEASE_ID_RE = re.compile(r"^\d{1,4}\.\d{1,4}\.\d{1,4}-b\d{1,9}$")
SIGNATURE_RE = re.compile(r"^[A-Za-z0-9+/]{40,200}={0,2}$")
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
FILE_NAMES = frozenset({"manifest.json", "main.js", "styles.css"})
REQUIRED_FILES = frozenset({"manifest.json", "main.js"})
RELEASE_FORMAT = 1
MAX_RELEASE_JSON_BYTES = 16 * 1024
MAX_FILE_BYTES = 8 * 1024 * 1024


@dataclass(frozen=True)
class PublishedRelease:
    plugin_id: str
    release_id: str
    seq: int
    release_json: str
    signature: str


def _read_capped(path: Path, cap: int) -> bytes | None:
    try:
        if not path.is_file() or path.stat().st_size > cap:
            return None
        return path.read_bytes()
    except OSError:
        return None


class ReleaseStore:
    def __init__(self, root: Path) -> None:
        self._root = root

    def _load(self, plugin_id: str, release_dir: Path) -> PublishedRelease | None:
        """A structurally valid, unyanked release, or None. Never raises on bad input."""
        if (release_dir / "YANKED").exists():
            return None
        raw = _read_capped(release_dir / "release.json", MAX_RELEASE_JSON_BYTES)
        sig = _read_capped(release_dir / "release.json.sig", 1024)
        if raw is None or sig is None:
            return None
        try:
            text = raw.decode("utf-8")
            doc = json.loads(text)
            signature = sig.decode("ascii").strip()
        except (UnicodeDecodeError, json.JSONDecodeError):
            return None
        if not isinstance(doc, dict) or not SIGNATURE_RE.match(signature):
            return None
        files = doc.get("files")
        seq = doc.get("seq")
        if (
            doc.get("format") != RELEASE_FORMAT
            or doc.get("plugin_id") != plugin_id
            or doc.get("release_id") != release_dir.name
            or not isinstance(seq, int)
            or isinstance(seq, bool)
            or seq < 1
            or not isinstance(files, list)
        ):
            return None
        names = set()
        for entry in files:
            if not isinstance(entry, dict) or entry.get("name") not in FILE_NAMES:
                return None
            if not isinstance(entry.get("sha256"), str) or not SHA256_RE.match(entry["sha256"]):
                return None
            names.add(entry["name"])
        if not REQUIRED_FILES <= names or not all((release_dir / n).is_file() for n in names):
            return None
        return PublishedRelease(plugin_id, release_dir.name, seq, text, signature)

    def current(self) -> list[PublishedRelease]:
        """The current release of every plugin that has one, sorted by plugin id."""
        if not self._root.is_dir():
            return []
        out: list[PublishedRelease] = []
        for plugin_dir in sorted(self._root.iterdir()):
            if not PLUGIN_ID_RE.match(plugin_dir.name) or not plugin_dir.is_dir():
                continue
            best: PublishedRelease | None = None
            for release_dir in plugin_dir.iterdir():
                if not RELEASE_ID_RE.match(release_dir.name) or not release_dir.is_dir():
                    continue
                release = self._load(plugin_dir.name, release_dir)
                if release is not None and (best is None or release.seq > best.seq):
                    best = release
            if best is not None:
                out.append(best)
        return out

    def file_bytes(self, plugin_id: str, release_id: str, name: str) -> bytes | None:
        """Bytes of one allowlisted file of a valid, unyanked release; None for anything else."""
        if not (PLUGIN_ID_RE.match(plugin_id) and RELEASE_ID_RE.match(release_id) and name in FILE_NAMES):
            return None
        release_dir = self._root / plugin_id / release_id
        if self._load(plugin_id, release_dir) is None:
            return None
        path = release_dir / name
        try:
            # Defence in depth against a symlink planted in the release tree.
            if not path.resolve().is_relative_to(self._root.resolve()):
                return None
        except OSError:
            return None
        return _read_capped(path, MAX_FILE_BYTES)
