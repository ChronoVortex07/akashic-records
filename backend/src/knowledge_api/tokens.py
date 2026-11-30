"""Device tokens: individually revocable bearer credentials, stored hashed.

Token format: ``kapi_<id>_<secret>`` where ``id`` is 12 lowercase hex chars (public,
used for lookup and logs) and ``secret`` is 43 url-safe chars (256 bits of entropy).
The tokens file stores only the SHA-256 of the full token. Because the secret is a
high-entropy random value (not a password), a fast hash is appropriate.

The server re-reads the file whenever its (inode, mtime, size) signature changes, so
``revoke`` takes effect on the next request without a restart. A corrupt file fails
closed (``TokenStoreError``) instead of silently keeping an older snapshot that might
still contain a token the operator just revoked.
"""

from __future__ import annotations

import contextlib
import fcntl
import hashlib
import hmac
import json
import os
import re
import secrets
import tempfile
import threading
from collections.abc import Iterator
from dataclasses import asdict, dataclass, replace
from datetime import UTC, datetime
from pathlib import Path

TOKEN_PREFIX = "kapi"
FILE_VERSION = 1
_TOKEN_RE = re.compile(r"^kapi_([0-9a-f]{12})_([A-Za-z0-9_-]{43})$")
_ID_RE = re.compile(r"^[0-9a-f]{12}$")
_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$")
_SHA_RE = re.compile(r"^[0-9a-f]{64}$")
_DUMMY_HASH = "0" * 64


class TokenStoreError(Exception):
    """The tokens file exists but cannot be read or parsed."""


class TokenAdminError(ValueError):
    """Invalid administrative request (bad name, unknown id, ...)."""


@dataclass(frozen=True)
class TokenRecord:
    id: str
    name: str
    sha256: str
    created_at: str
    revoked_at: str | None = None

    @property
    def active(self) -> bool:
        return self.revoked_at is None


@dataclass(frozen=True)
class Principal:
    token_id: str
    token_name: str


def _now_iso() -> str:
    return datetime.now(UTC).isoformat(timespec="seconds").replace("+00:00", "Z")


def hash_token(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def _parse(text: str) -> dict[str, TokenRecord]:
    try:
        doc = json.loads(text)
    except json.JSONDecodeError as exc:
        raise TokenStoreError("tokens file is not valid JSON") from exc
    if not isinstance(doc, dict) or doc.get("version") != FILE_VERSION:
        raise TokenStoreError("tokens file has an unsupported format version")
    entries = doc.get("tokens")
    if not isinstance(entries, list):
        raise TokenStoreError("tokens file has no token list")
    records: dict[str, TokenRecord] = {}
    for entry in entries:
        if not isinstance(entry, dict):
            raise TokenStoreError("tokens file has a malformed entry")
        try:
            record = TokenRecord(
                id=str(entry["id"]),
                name=str(entry["name"]),
                sha256=str(entry["sha256"]),
                created_at=str(entry["created_at"]),
                revoked_at=None if entry.get("revoked_at") is None else str(entry["revoked_at"]),
            )
        except KeyError as exc:
            raise TokenStoreError("tokens file entry is missing a field") from exc
        if not _ID_RE.match(record.id) or not _SHA_RE.match(record.sha256):
            raise TokenStoreError("tokens file entry has an invalid id or hash")
        if record.id in records:
            raise TokenStoreError("tokens file has a duplicate id")
        records[record.id] = record
    return records


class TokenStore:
    """Read side, used by the server. Thread-safe; reloads on file change."""

    def __init__(self, path: Path) -> None:
        self._path = path
        self._lock = threading.Lock()
        self._signature: tuple[int, int, int] | None = None
        self._loaded = False
        self._records: dict[str, TokenRecord] = {}
        self._error: TokenStoreError | None = None

    @property
    def path(self) -> Path:
        return self._path

    def _current_signature(self) -> tuple[int, int, int] | None:
        try:
            st = self._path.stat()
        except FileNotFoundError:
            return None
        return (st.st_ino, st.st_mtime_ns, st.st_size)

    def _refresh(self) -> None:
        signature = self._current_signature()
        if self._loaded and signature == self._signature:
            return
        self._signature = signature
        self._loaded = True
        if signature is None:
            # No file means no tokens: every protected request is rejected (fail closed).
            self._records, self._error = {}, None
            return
        try:
            text = self._path.read_text(encoding="utf-8")
            self._records, self._error = _parse(text), None
        except TokenStoreError as exc:
            self._records, self._error = {}, exc
        except OSError as exc:
            self._records, self._error = {}, TokenStoreError(f"tokens file unreadable ({exc.__class__.__name__})")

    def status(self) -> tuple[int, TokenStoreError | None]:
        """(active token count, load error) — for startup diagnostics, never secrets."""
        with self._lock:
            self._refresh()
            return sum(1 for r in self._records.values() if r.active), self._error

    def authenticate(self, token: str) -> Principal | None:
        """Return the principal for a valid, unrevoked token, else None.

        Raises TokenStoreError if the store is unusable (callers answer 503, not 401).
        """
        with self._lock:
            self._refresh()
            if self._error is not None:
                raise self._error
            records = self._records
        match = _TOKEN_RE.match(token)
        record = records.get(match.group(1)) if match else None
        expected = record.sha256 if record is not None else _DUMMY_HASH
        # Always run one constant-time comparison so timing does not depend on lookup.
        matches = hmac.compare_digest(hash_token(token), expected)
        if record is None or not matches or not record.active:
            return None
        return Principal(token_id=record.id, token_name=record.name)


# --- administrative side (CLI) -------------------------------------------------------


@contextlib.contextmanager
def _locked(path: Path) -> Iterator[None]:
    path.parent.mkdir(parents=True, exist_ok=True)
    lock_path = path.with_name(path.name + ".lock")
    fd = os.open(lock_path, os.O_RDWR | os.O_CREAT, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        fcntl.flock(fd, fcntl.LOCK_UN)
        os.close(fd)


def load_records(path: Path) -> list[TokenRecord]:
    if not path.exists():
        return []
    return list(_parse(path.read_text(encoding="utf-8")).values())


def _write_records(path: Path, records: list[TokenRecord]) -> None:
    doc = {"version": FILE_VERSION, "tokens": [asdict(r) for r in records]}
    fd, tmp = tempfile.mkstemp(prefix=".tokens-", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(doc, fh, indent=2)
            fh.write("\n")
            fh.flush()
            os.fsync(fh.fileno())
        os.chmod(tmp, 0o600)
        os.replace(tmp, path)  # atomic: readers see the old or the new file, never half
    except BaseException:
        with contextlib.suppress(FileNotFoundError):
            os.unlink(tmp)
        raise


def create_token(path: Path, name: str) -> tuple[TokenRecord, str]:
    """Create a device token. Returns (record, plaintext). Plaintext is never stored."""
    if not _NAME_RE.match(name):
        raise TokenAdminError("name must be 1-64 chars of [A-Za-z0-9 ._-], starting alphanumeric")
    with _locked(path):
        records = load_records(path)
        existing = {r.id for r in records}
        token_id = secrets.token_hex(6)
        while token_id in existing:
            token_id = secrets.token_hex(6)
        plaintext = f"{TOKEN_PREFIX}_{token_id}_{secrets.token_urlsafe(32)}"
        record = TokenRecord(id=token_id, name=name, sha256=hash_token(plaintext), created_at=_now_iso())
        _write_records(path, [*records, record])
    return record, plaintext


def revoke_token(path: Path, token_id: str) -> TokenRecord:
    with _locked(path):
        records = load_records(path)
        for index, record in enumerate(records):
            if record.id == token_id:
                if record.revoked_at is None:
                    record = replace(record, revoked_at=_now_iso())
                    records[index] = record
                    _write_records(path, records)
                return record
    raise TokenAdminError(f"no token with id {token_id!r}")
