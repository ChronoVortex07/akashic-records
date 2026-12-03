"""Content-addressed blob storage for synchronized document snapshots."""

from __future__ import annotations

import hashlib
import hmac
import os
import re
import tempfile
from pathlib import Path
from typing import Protocol

from knowledge_api.sync.staging import KeyedLocks


_SHA256_RE = re.compile(r"[0-9a-f]{64}")


class BlobCorrupt(Exception):
    """Raised when stored blob bytes do not match their content address."""


class BlobStore(Protocol):
    def older_than(self, cutoff: float) -> list[str]:
        """List physical content addresses with modification times before cutoff."""

    def mtime(self, sha256: str) -> float:
        """Return the physical blob's modification time."""

    def put(self, data: bytes) -> str:
        """Store bytes and return their lowercase SHA-256 content address."""

    def get(self, sha256: str) -> bytes:
        """Load bytes by content address."""

    def delete(self, sha256: str) -> None:
        """Delete bytes by content address if they exist."""

    def adopt(self, source: Path, sha256: str) -> None:
        """Move an already-verified file into its content address."""

    def size(self, sha256: str) -> int:
        """Return the stored byte length for a content address."""

    def read_range(self, sha256: str, start: int, length: int) -> bytes:
        """Read at most ``length`` bytes starting at ``start``."""


class LocalBlobStore:
    """Store blobs below a two-level, hash-derived directory hierarchy."""

    def __init__(self, root: Path):
        self.root = root
        self._adopt_locks = KeyedLocks()

    def put(self, data: bytes) -> str:
        sha256 = hashlib.sha256(data).hexdigest()
        destination = self._path(sha256)
        destination.parent.mkdir(parents=True, exist_ok=True)

        temporary: Path | None = None
        try:
            with tempfile.NamedTemporaryFile(
                mode="wb",
                dir=destination.parent,
                prefix=f".{sha256}.",
                delete=False,
            ) as file:
                temporary = Path(file.name)
                file.write(data)
                file.flush()
                os.fsync(file.fileno())
            os.replace(temporary, destination)
            temporary = None
            self._fsync_directory(destination.parent)
        finally:
            if temporary is not None:
                temporary.unlink(missing_ok=True)

        return sha256

    def get(self, sha256: str) -> bytes:
        data = self._path(sha256).read_bytes()
        actual = hashlib.sha256(data).hexdigest()
        if not hmac.compare_digest(actual, sha256):
            raise BlobCorrupt(f"blob {sha256} does not match its content address")
        return data

    def delete(self, sha256: str) -> None:
        self._path(sha256).unlink(missing_ok=True)

    def older_than(self, cutoff: float) -> list[str]:
        candidates = []
        for path in self.root.glob("*/*/*"):
            if _SHA256_RE.fullmatch(path.name) is None or path != self._path(path.name):
                continue
            try:
                if path.is_file() and path.stat().st_mtime < cutoff:
                    candidates.append(path.name)
            except FileNotFoundError:
                pass
        return sorted(candidates)

    def mtime(self, sha256: str) -> float:
        return self._path(sha256).stat().st_mtime

    def adopt(self, source: Path, sha256: str) -> None:
        destination = self._path(sha256)
        destination.parent.mkdir(parents=True, exist_ok=True)
        with self._adopt_locks.hold(sha256):
            if destination.exists():
                source.unlink()
                return
            os.replace(source, destination)
            self._fsync_directory(destination.parent)

    def size(self, sha256: str) -> int:
        return self._path(sha256).stat().st_size

    def read_range(self, sha256: str, start: int, length: int) -> bytes:
        with self._path(sha256).open("rb") as file:
            file.seek(start)
            return file.read(length)

    def _path(self, sha256: str) -> Path:
        if _SHA256_RE.fullmatch(sha256) is None:
            raise ValueError("sha256 must be 64 lowercase hexadecimal characters")
        return self.root / sha256[:2] / sha256[2:4] / sha256

    @staticmethod
    def _fsync_directory(path: Path) -> None:
        flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0)
        descriptor = os.open(path, flags)
        try:
            os.fsync(descriptor)
        finally:
            os.close(descriptor)
