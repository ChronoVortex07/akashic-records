"""On-disk staging and per-upload locking for attachment uploads."""

from __future__ import annotations

import hashlib
import os
import re
import threading
from collections.abc import Iterator
from contextlib import AbstractContextManager, contextmanager
from dataclasses import dataclass, field
from pathlib import Path


_UPLOAD_ID_RE = re.compile(r"[0-9a-f]{32}")
_HASH_CHUNK_SIZE = 1024 * 1024


class StagingStore:
    """Store incomplete uploads as sparse files keyed by upload id."""

    def __init__(self, root: Path):
        self.root = root

    def create(self, upload_id: str, size: int) -> None:
        destination = self.path(upload_id)
        destination.parent.mkdir(parents=True, exist_ok=True)
        with destination.open("xb") as file:
            file.truncate(size)

    def write(self, upload_id: str, offset: int, data: bytes) -> None:
        with self.path(upload_id).open("r+b") as file:
            file.seek(offset)
            file.write(data)
            file.flush()
            os.fsync(file.fileno())

    def sha256(self, upload_id: str) -> str:
        digest = hashlib.sha256()
        with self.path(upload_id).open("rb") as file:
            while chunk := file.read(_HASH_CHUNK_SIZE):
                digest.update(chunk)
        return digest.hexdigest()

    def path(self, upload_id: str) -> Path:
        if _UPLOAD_ID_RE.fullmatch(upload_id) is None:
            raise ValueError("upload_id must be 32 lowercase hexadecimal characters")
        return self.root / upload_id

    def delete(self, upload_id: str) -> None:
        self.path(upload_id).unlink(missing_ok=True)

    def ids(self) -> set[str]:
        if not self.root.exists():
            return set()
        return {
            entry.name
            for entry in self.root.iterdir()
            if _UPLOAD_ID_RE.fullmatch(entry.name) is not None and entry.is_file()
        }


@dataclass
class _LockEntry:
    lock: threading.Lock = field(default_factory=threading.Lock)
    users: int = 0


class KeyedLocks:
    """Serialize work for one key without coupling work for other keys."""

    def __init__(self) -> None:
        self._guard = threading.Lock()
        self._locks: dict[str, _LockEntry] = {}

    def hold(self, key: str) -> AbstractContextManager[None]:
        return self._hold(key)

    @contextmanager
    def _hold(self, key: str) -> Iterator[None]:
        with self._guard:
            entry = self._locks.setdefault(key, _LockEntry())
            entry.users += 1

        entry.lock.acquire()
        try:
            yield
        finally:
            entry.lock.release()
            with self._guard:
                entry.users -= 1
                if entry.users == 0:
                    del self._locks[key]
