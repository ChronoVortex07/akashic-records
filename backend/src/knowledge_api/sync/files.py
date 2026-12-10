"""Transactional attachment uploads, immutable versions, and owner storage."""

from __future__ import annotations

import hashlib
import json
import os
import re
import secrets
import sqlite3
from contextlib import ExitStack
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Literal

from knowledge_api.audit import AuditLog
from knowledge_api.clock import Clock, format_utc
from knowledge_api.config import PIECE_BYTES, Settings
from knowledge_api.db import Database
from knowledge_api.errors import ApiError, ErrorCode

from . import node_rows, policy, quota
from .blobs import BlobStore
from .feed_notify import FeedNotifier
from .feed_store import write_event
from .models import NodeView
from .policy import NotVisible, Permission
from .staging import KeyedLocks, StagingStore

_SHA256_RE = re.compile(r"[0-9a-f]{64}")
_MAX_OPEN_UPLOADS = 8
_UPLOAD_LIFETIME = timedelta(hours=24)
_RECEIPT_LIFETIME = timedelta(days=30)
_MAX_THUMBNAIL_BYTES = 49_152


class FileTooLarge(Exception):
    def __init__(self, max_file_bytes: int):
        super().__init__("file exceeds size limit")
        self.max_file_bytes = max_file_bytes


class PieceMismatch(Exception):
    """A piece has the wrong bounds/hash, or the upload is no longer open."""


class UploadMismatch(Exception):
    """The declared content does not match the complete uploaded bytes."""


class UploadCancelled(Exception):
    """This session's intent was cancelled and cannot be started again."""


class TooManyUploads(Exception):
    """The uploading user already has eight active uploads."""


class RangeNotSatisfiable(Exception):
    def __init__(self, size: int):
        super().__init__("range is not satisfiable")
        self.size = size


class InvalidThumbnail(Exception):
    """Thumbnail bytes or declared media type are not accepted."""


@dataclass(frozen=True)
class ReplacedVersion:
    version_id: str
    device_name: str | None


@dataclass(frozen=True)
class CommitResult:
    node: NodeView
    version_id: str
    replaced: ReplacedVersion | None


@dataclass(frozen=True)
class UploadStart:
    status: Literal["open", "committed"]
    upload_id: str | None
    missing: list[int]
    result: CommitResult | None


@dataclass(frozen=True)
class FileVersionView:
    id: str
    created_at: str
    reason: Literal["upload", "restored"]
    size: int
    sha256: str
    device_name: str | None
    author_display_name: str | None


@dataclass(frozen=True)
class StorageView:
    used_bytes: int
    quota_bytes: int
    max_file_bytes: int
    piece_bytes: int
    mobile_download_bytes: int


class FileService:
    def __init__(
        self,
        db: Database,
        blobs: BlobStore,
        staging: StagingStore,
        clock: Clock,
        notifier: FeedNotifier,
        audit: AuditLog,
        settings: Settings,
    ) -> None:
        self._db = db
        self._blobs = blobs
        self._staging = staging
        self._clock = clock
        self._notifier = notifier
        self._audit = audit
        self._settings = settings
        # Maintenance must use this instance, including this lock set. Acquire
        # upload locks BEFORE SQLite's write lock everywhere to avoid deadlocks.
        self._locks = KeyedLocks()

    def start_upload(
        self,
        user_id: str,
        session_id: str,
        vault_id: str,
        node_id: str,
        sha256: str,
        size: int,
        base_version_id: str | None,
        intent_id: str,
    ) -> UploadStart:
        try:
            return self._start_upload(
                user_id, session_id, vault_id, node_id, sha256, size, base_version_id, intent_id
            )
        except quota.QuotaExceeded:
            # The refused reservation transaction has already rolled back.
            # Recording within it would silently discard the refusal audit.
            with self._db.connect() as conn:
                conn.execute("BEGIN IMMEDIATE")
                self._audit.record(
                    conn, action="quota.refused", actor_user_id=user_id,
                    device_session_id=session_id, target_type="node",
                    target_id=node_id, details={"size": size},
                )
            raise

    def _start_upload(
        self,
        user_id: str,
        session_id: str,
        vault_id: str,
        node_id: str,
        sha256: str,
        size: int,
        base_version_id: str | None,
        intent_id: str,
    ) -> UploadStart:
        if re.fullmatch(r"[0-9a-f]{32}", intent_id) is None:
            raise ValueError("invalid upload intent")
        key = (session_id, intent_id)
        while True:
            with self._db.connect() as conn:
                observed = self._find_upload(conn, key)
            observed_id = None if observed is None else observed["id"]
            new_id = secrets.token_hex(16)
            # Lock the existing row and the prospective new staging id before
            # opening the transaction. Re-read after acquiring both locks.
            with ExitStack() as locks:
                if observed_id is not None:
                    locks.enter_context(self._locks.hold(observed_id))
                locks.enter_context(self._locks.hold(new_id))
                created = False
                cleanup_id: str | None = None
                sequence: int | None = None
                try:
                    with self._db.connect() as conn:
                        conn.execute("BEGIN IMMEDIATE")
                        if conn.execute(
                            "SELECT 1 FROM cancelled_upload_intents WHERE device_session_id = ? AND intent_id = ?",
                            key,
                        ).fetchone() is not None:
                            raise UploadCancelled()
                        node = self._require_file(conn, user_id, node_id, Permission.WRITE, allow_trashed=True)
                        if node["vault_id"] != vault_id:
                            policy.require(conn, user_id, vault_id, Permission.WRITE)
                            if vault_id in {row["id"] for row in policy.root_chain(conn, node["vault_id"])[1:]}:
                                raise ApiError(409, ErrorCode.MOVED, "Item moved to a nested root", extra={"root_id": node["vault_id"]})
                            raise NotVisible()
                        if size < 0 or _SHA256_RE.fullmatch(sha256) is None:
                            raise ValueError("invalid upload size or content address")
                        existing = self._find_upload(conn, key)
                        if (None if existing is None else existing["id"]) != observed_id:
                            continue
                        if existing is not None:
                            if existing["user_id"] != user_id:
                                raise NotVisible()
                            if (existing["node_id"], existing["vault_id"], existing["sha256"],
                                existing["size"], existing["base_version_id"]) != (
                                    node_id, vault_id, sha256, size, base_version_id):
                                raise UploadMismatch()
                            if existing["status"] == "committed":
                                return UploadStart("committed", None, [], self._result(
                                    conn, node, existing["version_id"], existing["replaced_version_id"],
                                ))
                        before_incoming = node_rows.described_incoming_upload(
                            conn, node_id
                        )
                        if size > self._settings.max_file_bytes:
                            raise FileTooLarge(self._settings.max_file_bytes)
                        owner = quota.vault_owner(conn, vault_id)
                        current = conn.execute(
                            "SELECT * FROM versions WHERE id = ? AND node_id = ? AND kind = 'file'",
                            (node["current_version_id"], node_id),
                        ).fetchone()
                        unchanged = current is not None and current["sha256"] == sha256
                        held = policy.can_read_blob(conn, user_id, sha256)
                        now = format_utc(self._clock.now())
                        if unchanged or held:
                            if self._blobs.size(sha256) != size:
                                raise UploadMismatch()
                            quota.recompute(conn, owner)
                            quota.require_room(conn, owner, 0 if quota.holds_blob(conn, owner, sha256) else size)
                            if unchanged:
                                result = self._result(conn, node, current["id"], None)
                            else:
                                result, sequence = self._new_version(
                                    conn, node, user_id, session_id, sha256, size,
                                    "upload", base_version_id, now,
                                )
                            receipt_id = new_id if existing is None else existing["id"]
                            if existing is None:
                                conn.execute(
                                    """INSERT INTO uploads
                                       (id, intent_id, vault_id, node_id, user_id, device_session_id,
                                        sha256, size, base_version_id, created_at, last_activity_at)
                                       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                                    (receipt_id, intent_id, vault_id, node_id, user_id, session_id,
                                     sha256, size, base_version_id, now, now),
                                )
                            self._mark_committed(conn, receipt_id, result, now)
                            if existing is not None:
                                cleanup_id = existing["id"]
                            quota.recompute(conn, owner)
                            response = UploadStart("committed", None, [], result)
                        elif existing is not None and existing["status"] != "committed":
                            # No commit can still be running while we own its
                            # lock. Recover a prior interrupted commit for resume.
                            conn.execute(
                                "UPDATE uploads SET status = 'open', last_activity_at = ? WHERE id = ?",
                                (now, existing["id"]),
                            )
                            existing = self._recover_staging(conn, existing)
                            response = UploadStart("open", existing["id"], self._missing(existing), None)
                        else:
                            count = conn.execute(
                                """SELECT count(*) FROM uploads WHERE user_id = ?
                                   AND status IN ('open', 'committing')""", (user_id,),
                            ).fetchone()[0]
                            if count >= _MAX_OPEN_UPLOADS:
                                raise TooManyUploads()
                            quota.recompute(conn, owner)
                            quota.require_room(conn, owner, size)
                            self._staging.create(new_id, size)
                            created = True
                            conn.execute(
                                """INSERT INTO uploads
                                   (id, intent_id, vault_id, node_id, user_id, device_session_id,
                                    sha256, size, base_version_id, created_at, last_activity_at)
                                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                                (new_id, intent_id, vault_id, node_id, user_id, session_id,
                                 sha256, size, base_version_id, now, now),
                            )
                            quota.recompute(conn, owner)
                            response = UploadStart("open", new_id, list(range(self._piece_count(size))), None)
                        _, sequence, _ = self._announce_incoming_change(
                            conn,
                            vault_id,
                            node_id,
                            before_incoming,
                            now,
                            sequence,
                        )
                except BaseException:
                    if created:
                        self._staging.delete(new_id)
                    raise
                if cleanup_id is not None:
                    self._staging.delete(cleanup_id)
            if sequence is not None:
                self._notifier.publish(vault_id, sequence)
            return response

    def put_piece(
        self, user_id: str, session_id: str, upload_id: str,
        index: int, data: bytes, piece_sha256: str,
    ) -> list[int]:
        sequence: int | None = None
        vault_id: str | None = None
        with self._locks.hold(upload_id):
            with self._db.connect() as conn:
                conn.execute("BEGIN IMMEDIATE")
                upload, node = self._require_upload(
                    conn, user_id, session_id, upload_id
                )
                if upload["status"] != "open":
                    raise PieceMismatch()
                offset = index * PIECE_BYTES
                if (
                    index < 0 or index >= self._piece_count(upload["size"])
                    or len(data) != min(PIECE_BYTES, upload["size"] - offset)
                    or hashlib.sha256(data).hexdigest() != piece_sha256
                ):
                    raise PieceMismatch()
                before_incoming = node_rows.described_incoming_upload(
                    conn, node["id"]
                )
                upload = self._recover_staging(conn, upload)
                received = set(json.loads(upload["received_json"]))
                if index in received:
                    # Retried pieces are immutable. In particular, a failed DB
                    # commit may have left staging hard-linked to a blob.
                    with self._staging.path(upload_id).open("rb") as staged:
                        staged.seek(offset)
                        if staged.read(len(data)) != data:
                            raise PieceMismatch()
                else:
                    self._staging.write(upload_id, offset, data)
                received.add(index)
                received_json = json.dumps(sorted(received))
                now_value = self._clock.now()
                now = format_utc(now_value)
                conn.execute(
                    "UPDATE uploads SET received_json = ?, last_activity_at = ? WHERE id = ?",
                    (received_json, now, upload_id),
                )
                verified = node_rows.received_bytes(upload["size"], received_json)
                after_incoming, sequence, incoming_announced = (
                    self._announce_incoming_change(
                        conn,
                        node["vault_id"],
                        node["id"],
                        before_incoming,
                        now,
                    )
                )
                announced_at = upload["announced_at"]
                enough_time = announced_at is None or (
                    now_value
                    - datetime.fromisoformat(announced_at.replace("Z", "+00:00"))
                    >= timedelta(seconds=2)
                )
                enough_bytes = (
                    verified - upload["announced_received"]
                ) * 100 >= upload["size"] * 5
                if (
                    not incoming_announced
                    and after_incoming is not None
                    and after_incoming.id == upload_id
                    and enough_time
                    and enough_bytes
                ):
                    sequence = write_event(
                        conn, node["vault_id"], node["id"], "node.upsert", now
                    )
                    conn.execute(
                        """UPDATE uploads
                           SET announced_received = ?, announced_at = ?
                           WHERE id = ?""",
                        (verified, now, upload_id),
                    )
                if sequence is not None:
                    vault_id = node["vault_id"]
                missing = [
                    i
                    for i in range(self._piece_count(upload["size"]))
                    if i not in received
                ]
        if sequence is not None:
            assert vault_id is not None
            self._notifier.publish(vault_id, sequence)
        return missing

    def commit_upload(self, user_id: str, session_id: str, upload_id: str) -> CommitResult:
        with self._locks.hold(upload_id):
            committing_sequence: int | None = None
            committing_vault_id: str | None = None
            with self._db.connect() as conn:
                conn.execute("BEGIN IMMEDIATE")
                upload, node = self._require_upload(conn, user_id, session_id, upload_id)
                if upload["status"] == "committed":
                    return self._result(conn, node, upload["version_id"], upload["replaced_version_id"])
                before_incoming = node_rows.described_incoming_upload(
                    conn, node["id"]
                )
                committing_at = format_utc(self._clock.now())
                conn.execute(
                    "UPDATE uploads SET status = 'committing', last_activity_at = ? WHERE id = ?",
                    (committing_at, upload_id),
                )
                _, committing_sequence, _ = self._announce_incoming_change(
                    conn,
                    node["vault_id"],
                    node["id"],
                    before_incoming,
                    committing_at,
                )
                committing_vault_id = node["vault_id"]

            if committing_sequence is not None:
                assert committing_vault_id is not None
                self._notifier.publish(committing_vault_id, committing_sequence)

            # Hash outside the SQLite write transaction, but with the upload
            # lock held from status transition through adoption and commit.
            try:
                valid = (
                    not self._missing(upload)
                    and self._staging.path(upload_id).stat().st_size == upload["size"]
                    and self._staging.sha256(upload_id) == upload["sha256"]
                )
            except FileNotFoundError:
                valid = False
            if not valid:
                self._discard_upload(upload_id)
                raise UploadMismatch()

            adoption_started = False
            try:
                with self._db.connect() as conn:
                    conn.execute("BEGIN IMMEDIATE")
                    upload, node = self._require_upload(conn, user_id, session_id, upload_id)
                    before_incoming = node_rows.described_incoming_upload(
                        conn, node["id"]
                    )
                    # Adoption is inside the same write transaction as the version
                    # reference, so GC cannot delete a blob between these steps.
                    adoption_started = True
                    self._adopt_verified(upload_id, upload["sha256"])
                    now = format_utc(self._clock.now())
                    conn.execute(
                        "INSERT OR IGNORE INTO blobs(sha256, size, created_at) VALUES (?, ?, ?)",
                        (upload["sha256"], upload["size"], now),
                    )
                    result, sequence = self._new_version(
                        conn, node, user_id, session_id, upload["sha256"], upload["size"],
                        "upload", upload["base_version_id"], now,
                    )
                    self._mark_committed(conn, upload_id, result, now)
                    _, sequence, _ = self._announce_incoming_change(
                        conn,
                        node["vault_id"],
                        node["id"],
                        before_incoming,
                        now,
                        sequence,
                    )
                    # The full size was already reserved. Converting it to a
                    # reference adds no bytes, even if quota was lowered meanwhile.
                    quota.recompute(conn, quota.vault_owner(conn, node["vault_id"]))
            except BaseException:
                if adoption_started:
                    # Rollback removes metadata, not adopted bytes. Recheck after
                    # taking the write lock: another upload may now reference them.
                    with self._db.connect() as conn:
                        conn.execute("BEGIN IMMEDIATE")
                        self._delete_untracked_blob(conn, upload["sha256"])
                raise
            self._staging.delete(upload_id)
        self._notifier.publish(node["vault_id"], sequence)
        return result

    def read_range(
        self, user_id: str, node_id: str, version_id: str,
        start: int, end_inclusive: int | None,
    ) -> tuple[bytes, int, int]:
        with self._db.connect() as conn:
            conn.execute("BEGIN")
            self._require_file(conn, user_id, node_id, Permission.READ)
            version = self._version(conn, node_id, version_id)
            size = version["size"]
            if size == 0 and start == 0 and end_inclusive is None:
                return b"", 0, 0
            if start < 0 or start >= size or (end_inclusive is not None and end_inclusive < start):
                raise RangeNotSatisfiable(size)
            end = size - 1 if end_inclusive is None else min(end_inclusive, size - 1)
            data = self._blobs.read_range(version["sha256"], start, end - start + 1)
        return data, start, size

    def put_thumbnail(
        self,
        user_id: str,
        session_id: str,
        node_id: str,
        version_id: str,
        data: bytes,
        content_type: str,
    ) -> bool:
        with self._db.connect() as conn:
            conn.execute("BEGIN")
            sha256 = self._version(conn, node_id, version_id)["sha256"]
        return self.put_content_thumbnail(
            user_id, session_id, node_id, sha256, data, content_type
        )

    def put_content_thumbnail(
        self,
        user_id: str,
        session_id: str,
        node_id: str,
        sha256: str,
        data: bytes,
        content_type: str,
    ) -> bool:
        del session_id  # Thumbnails are intentionally not audited.
        stored_sha256: str | None = None
        sequence: int | None = None
        vault_id: str | None = None
        try:
            with self._db.connect() as conn:
                conn.execute("BEGIN IMMEDIATE")
                node = self._require_file(conn, user_id, node_id, Permission.WRITE)
                before_incoming = node_rows.described_incoming_upload(conn, node_id)
                current_is_target = conn.execute(
                    """SELECT 1 FROM versions
                       WHERE id = ? AND node_id = ?
                         AND kind = 'file' AND sha256 = ?""",
                    (node["current_version_id"], node_id, sha256),
                ).fetchone() is not None
                referenced = conn.execute(
                    """SELECT 1 FROM versions
                       WHERE node_id = ? AND kind = 'file' AND sha256 = ?
                       UNION ALL
                       SELECT 1 FROM uploads
                       WHERE node_id = ? AND sha256 = ?
                         AND status IN ('open', 'committing')
                       LIMIT 1""",
                    (node_id, sha256, node_id, sha256),
                ).fetchone()
                if referenced is None:
                    raise NotVisible()
                if conn.execute(
                    """SELECT 1 FROM thumbnails
                       WHERE node_id = ? AND content_sha256 = ?""",
                    (node_id, sha256),
                ).fetchone() is not None:
                    return False
                if not self._valid_thumbnail(data, content_type):
                    raise InvalidThumbnail()

                owner = quota.vault_owner(conn, node["vault_id"])
                thumbnail_sha256 = hashlib.sha256(data).hexdigest()
                already_held = quota.holds_blob(conn, owner, thumbnail_sha256)
                quota.recompute(conn, owner)
                if not already_held:
                    quota.require_room(conn, owner, len(data))

                stored_sha256 = self._blobs.put(data)
                if stored_sha256 != thumbnail_sha256:
                    raise RuntimeError("blob store returned the wrong content address")
                now = format_utc(self._clock.now())
                conn.execute(
                    "INSERT OR IGNORE INTO blobs(sha256, size, created_at) VALUES (?, ?, ?)",
                    (thumbnail_sha256, len(data), now),
                )
                conn.execute(
                    """INSERT INTO thumbnails
                       (node_id, content_sha256, sha256, size, created_at)
                       VALUES (?, ?, ?, ?, ?)""",
                    (node_id, sha256, stored_sha256, len(data), now),
                )
                quota.recompute(conn, owner)
                _, sequence, _ = self._announce_incoming_change(
                    conn,
                    node["vault_id"],
                    node_id,
                    before_incoming,
                    now,
                )
                if sequence is None and current_is_target:
                    sequence = write_event(
                        conn, node["vault_id"], node_id, "node.upsert", now
                    )
                vault_id = node["vault_id"]
        except BaseException:
            if stored_sha256 is not None:
                with self._db.connect() as conn:
                    conn.execute("BEGIN IMMEDIATE")
                    self._delete_untracked_blob(conn, stored_sha256)
            raise
        if sequence is not None:
            assert vault_id is not None
            self._notifier.publish(vault_id, sequence)
        return True

    def get_thumbnail(
        self,
        user_id: str,
        node_id: str,
        version_id: str,
    ) -> bytes:
        with self._db.connect() as conn:
            conn.execute("BEGIN")
            sha256 = self._version(conn, node_id, version_id)["sha256"]
        return self.get_content_thumbnail(user_id, node_id, sha256)

    def get_content_thumbnail(
        self,
        user_id: str,
        node_id: str,
        sha256: str,
    ) -> bytes:
        with self._db.connect() as conn:
            conn.execute("BEGIN")
            self._require_file(conn, user_id, node_id, Permission.READ)
            thumbnail = conn.execute(
                """SELECT sha256 FROM thumbnails
                   WHERE node_id = ? AND content_sha256 = ?""",
                (node_id, sha256),
            ).fetchone()
            if thumbnail is None:
                raise NotVisible()
            return self._blobs.get(thumbnail["sha256"])

    def list_versions(self, user_id: str, node_id: str) -> list[FileVersionView]:
        with self._db.connect() as conn:
            conn.execute("BEGIN")
            self._require_file(conn, user_id, node_id, Permission.READ)
            rows = conn.execute(
                """SELECT v.id, v.created_at, v.reason, v.size, v.sha256,
                          d.name AS device_name,
                          CASE WHEN u.status <> 'deleted' THEN u.display_name END
                              AS author_display_name
                   FROM versions AS v
                   LEFT JOIN device_sessions AS d ON d.id = v.device_session_id
                   LEFT JOIN users AS u ON u.id = v.author_user_id
                   WHERE v.node_id = ? AND v.kind = 'file'
                   ORDER BY v.created_at DESC, v.rowid DESC""", (node_id,),
            ).fetchall()
        return [FileVersionView(**dict(row)) for row in rows]

    def restore_version(
        self, user_id: str, session_id: str, node_id: str, version_id: str,
    ) -> NodeView:
        with self._db.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            node = self._require_file(conn, user_id, node_id, Permission.WRITE)
            version = self._version(conn, node_id, version_id)
            result, sequence = self._new_version(
                conn, node, user_id, session_id, version["sha256"], version["size"],
                "restored", node["current_version_id"], format_utc(self._clock.now()),
            )
            self._audit.record(
                conn, action="version.restored", actor_user_id=user_id,
                device_session_id=session_id, target_type="version", target_id=version_id,
            )
            quota.recompute(conn, quota.vault_owner(conn, node["vault_id"]))
        self._notifier.publish(node["vault_id"], sequence)
        return result.node

    def storage(self, user_id: str) -> StorageView:
        with self._db.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute("SELECT quota_bytes FROM users WHERE id = ?", (user_id,)).fetchone()
            if row is None:
                raise NotVisible()
            used_bytes = quota.recompute(conn, user_id)
        return StorageView(
            used_bytes, row["quota_bytes"], self._settings.max_file_bytes,
            PIECE_BYTES, self._settings.mobile_download_bytes,
        )

    def expire_uploads(self) -> int:
        cutoff = format_utc(self._clock.now() - _UPLOAD_LIFETIME)
        receipt_cutoff = format_utc(self._clock.now() - _RECEIPT_LIFETIME)
        expired_where = """((status <> 'committed' AND last_activity_at <= ?)
                            OR (status = 'committed' AND last_activity_at <= ?))"""
        with self._db.connect() as conn:
            ids = [row["id"] for row in conn.execute(
                f"SELECT id FROM uploads WHERE {expired_where}", (cutoff, receipt_cutoff),
            )]
        with self._db.connect() as conn:
            expired = conn.execute(
                "DELETE FROM cancelled_upload_intents WHERE cancelled_at <= ?", (receipt_cutoff,),
            ).rowcount
        for upload_id in ids:
            announcement: tuple[str, int] | None = None
            with self._locks.hold(upload_id):
                with self._db.connect() as conn:
                    conn.execute("BEGIN IMMEDIATE")
                    row = conn.execute(
                        f"SELECT id FROM uploads WHERE id = ? AND {expired_where}",
                        (upload_id, cutoff, receipt_cutoff),
                    ).fetchone()
                    if row is None:
                        continue
                    announcement = self._discard_upload_in_transaction(
                        conn, upload_id
                    )
                    expired += 1
            if announcement is not None:
                self._notifier.publish(*announcement)
        return expired

    def cancel_upload(self, user_id: str, session_id: str, upload_id: str) -> None:
        with self._locks.hold(upload_id):
            with self._db.connect() as conn:
                upload = conn.execute("SELECT * FROM uploads WHERE id = ?", (upload_id,)).fetchone()
                if upload is None:
                    return
                if upload["user_id"] != user_id or upload["device_session_id"] != session_id:
                    raise NotVisible()
                if upload["status"] == "committed":
                    return
            self._discard_upload(upload_id)

    def cancel_upload_intent(self, user_id: str, session_id: str, intent_id: str) -> None:
        if re.fullmatch(r"[0-9a-f]{32}", intent_id) is None:
            raise ValueError("invalid upload intent")
        key = (session_id, intent_id)
        while True:
            announcement: tuple[str, int] | None = None
            with self._db.connect() as conn:
                observed = self._find_upload(conn, key)
            observed_id = None if observed is None else observed["id"]
            with ExitStack() as locks:
                if observed_id is not None:
                    locks.enter_context(self._locks.hold(observed_id))
                with self._db.connect() as conn:
                    conn.execute("BEGIN IMMEDIATE")
                    upload = self._find_upload(conn, key)
                    if (None if upload is None else upload["id"]) != observed_id:
                        continue
                    if upload is not None:
                        if upload["user_id"] != user_id:
                            raise NotVisible()
                        if upload["status"] == "committed":
                            return
                        announcement = self._discard_upload_in_transaction(
                            conn, upload["id"]
                        )
                    # Removal and tombstone commit atomically. Start rechecks this
                    # table under the same SQLite write lock before creating anything.
                    conn.execute(
                        """INSERT OR IGNORE INTO cancelled_upload_intents
                           (device_session_id, intent_id, cancelled_at) VALUES (?, ?, ?)""",
                        (*key, format_utc(self._clock.now())),
                    )
                if announcement is not None:
                    self._notifier.publish(*announcement)
                return

    def delete_orphan_staging(self) -> int:
        """Delete staging files that are not owned by an upload row."""

        deleted = 0
        for staging_id in sorted(self._staging.ids()):
            # Upload creation and temporary adoption both create their staging
            # paths while holding this same lock. Check ownership only after
            # waiting for that work, then recheck the path before counting it.
            with self._locks.hold(staging_id):
                with self._db.connect() as conn:
                    owned = conn.execute(
                        "SELECT 1 FROM uploads WHERE id = ?",
                        (staging_id,),
                    ).fetchone()
                if owned is not None or not self._staging.path(staging_id).is_file():
                    continue
                self._staging.delete(staging_id)
                deleted += 1
        return deleted

    def _adopt_verified(self, upload_id: str, sha256: str) -> None:
        # Keep the original staging inode until SQLite commits. If adoption or
        # any later SQL fails, retry still has the verified bytes. A temporary
        # staging id uses the same lock set, so future orphan cleanup can safely
        # collect it after a crash but cannot race an active adoption.
        adoption_id = secrets.token_hex(16)
        with self._locks.hold(adoption_id):
            source = self._staging.path(adoption_id)
            os.link(self._staging.path(upload_id), source)
            try:
                self._blobs.adopt(source, sha256)
            finally:
                self._staging.delete(adoption_id)

    def _recover_staging(self, conn: sqlite3.Connection, upload: sqlite3.Row) -> sqlite3.Row:
        # Caller holds the upload lock and BEGIN IMMEDIATE. Backup excludes
        # staging; a restored bitmap cannot be trusted without its sparse file.
        try:
            valid = self._staging.path(upload["id"]).stat().st_size == upload["size"]
        except FileNotFoundError:
            valid = False
        if not valid:
            self._staging.delete(upload["id"])
            self._staging.create(upload["id"], upload["size"])
            conn.execute("UPDATE uploads SET received_json = '[]' WHERE id = ?", (upload["id"],))
            return conn.execute("SELECT * FROM uploads WHERE id = ?", (upload["id"],)).fetchone()
        return upload

    def _delete_untracked_blob(self, conn: sqlite3.Connection, sha256: str) -> None:
        # Caller holds BEGIN IMMEDIATE through the reference check and unlink.
        # Leave recorded blobs to normal GC; rollback can leave an unrecorded
        # blob, including when adoption raises after moving the file. Unlinking
        # that pathname preserves the original staging hard link for retry.
        tracked = conn.execute(
            """SELECT 1 FROM blobs WHERE sha256 = ?
               UNION ALL SELECT 1 FROM versions WHERE sha256 = ?
               UNION ALL SELECT 1 FROM thumbnails WHERE sha256 = ? LIMIT 1""",
            (sha256, sha256, sha256),
        ).fetchone()
        if tracked is None:
            self._blobs.delete(sha256)

    @staticmethod
    def _announce_incoming_change(
        conn: sqlite3.Connection,
        vault_id: str,
        node_id: str,
        before: node_rows.DescribedIncomingUpload | None,
        now: str,
        sequence: int | None = None,
    ) -> tuple[node_rows.DescribedIncomingUpload | None, int | None, bool]:
        after = node_rows.described_incoming_upload(conn, node_id)
        selection_changed = (
            (before is None) != (after is None)
            or (
                before is not None
                and after is not None
                and (before.id, before.sha256) != (after.id, after.sha256)
            )
        )
        thumbnail_appeared = (
            before is not None
            and after is not None
            and (before.id, before.sha256) == (after.id, after.sha256)
            and not before.thumbnail
            and after.thumbnail
        )
        progress_reset = (
            before is not None
            and after is not None
            and (before.id, before.sha256) == (after.id, after.sha256)
            and after.received < before.received
        )
        announced = selection_changed or thumbnail_appeared or progress_reset
        if announced:
            if sequence is None:
                sequence = write_event(
                    conn, vault_id, node_id, "node.upsert", now
                )
            if (selection_changed or progress_reset) and after is not None:
                conn.execute(
                    """UPDATE uploads
                       SET announced_received = ?, announced_at = ?
                       WHERE id = ?""",
                    (after.received, now, after.id),
                )
        return after, sequence, announced

    def _discard_upload(self, upload_id: str) -> None:
        # Caller holds the upload lock; rollback must not resurrect a reservation
        # for an upload whose mismatch has already been reported to the client.
        with self._db.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            announcement = self._discard_upload_in_transaction(conn, upload_id)
        if announcement is not None:
            self._notifier.publish(*announcement)

    def _discard_upload_in_transaction(
        self, conn: sqlite3.Connection, upload_id: str
    ) -> tuple[str, int] | None:
        row = conn.execute(
            """SELECT u.vault_id, u.node_id, u.sha256
               FROM uploads AS u
               WHERE u.id = ?""",
            (upload_id,),
        ).fetchone()
        before_incoming = None
        if row is not None:
            before_incoming = node_rows.described_incoming_upload(
                conn, row["node_id"]
            )
            # Retry cleanup before losing its upload record if rollback
            # cleanup failed or the process stopped after adoption.
            self._delete_untracked_blob(conn, row["sha256"])
        self._staging.delete(upload_id)
        if row is not None:
            conn.execute("DELETE FROM uploads WHERE id = ?", (upload_id,))
            quota.recompute(conn, quota.vault_owner(conn, row["vault_id"]))
            _, sequence, _ = self._announce_incoming_change(
                conn,
                row["vault_id"],
                row["node_id"],
                before_incoming,
                format_utc(self._clock.now()),
            )
            if sequence is not None:
                return row["vault_id"], sequence
        return None

    def _new_version(
        self, conn: sqlite3.Connection, node: sqlite3.Row, user_id: str,
        session_id: str, sha256: str, size: int, reason: Literal["upload", "restored"],
        base_version_id: str | None, now: str,
    ) -> tuple[CommitResult, int]:
        version_id = secrets.token_hex(16)
        content_seq = node["content_seq"] + 1
        previous_id = node["current_version_id"]
        replaced_id = previous_id if previous_id != base_version_id else None
        conn.execute(
            """INSERT INTO versions
               (id, node_id, created_at, kind, reason, author_user_id,
                device_session_id, sha256, size, content_seq)
               VALUES (?, ?, ?, 'file', ?, ?, ?, ?, ?, ?)""",
            (version_id, node["id"], now, reason, user_id, session_id, sha256, size, content_seq),
        )
        conn.execute(
            "UPDATE nodes SET current_version_id = ?, content_seq = ?, updated_at = ? WHERE id = ?",
            (version_id, content_seq, now, node["id"]),
        )
        sequence = write_event(conn, node["vault_id"], node["id"], "node.upsert", now)
        if reason == "upload":
            self._audit.record(
                conn, action="file.committed", actor_user_id=user_id,
                device_session_id=session_id, target_type="node",
                target_id=node["id"], details={"size": size},
            )
        return self._result(conn, node, version_id, replaced_id), sequence

    @staticmethod
    def _mark_committed(conn: sqlite3.Connection, upload_id: str, result: CommitResult, now: str) -> None:
        conn.execute(
            """UPDATE uploads SET status = 'committed', version_id = ?,
                      replaced_version_id = ?, last_activity_at = ? WHERE id = ?""",
            (result.version_id, None if result.replaced is None else result.replaced.version_id, now, upload_id),
        )

    @staticmethod
    def _result(
        conn: sqlite3.Connection, node: sqlite3.Row,
        version_id: str, replaced_id: str | None,
    ) -> CommitResult:
        result_node = conn.execute(
            f"""SELECT {node_rows.NODE_COLUMNS}
                FROM (
                    SELECT id, parent_id, name, kind, revision, mount_root_id,
                           ? AS current_version_id
                    FROM nodes
                    WHERE id = ?
                ) AS n
                {node_rows.NODE_JOINS}""",
            (version_id, node["id"]),
        ).fetchone()
        if result_node is None or result_node["content_version_id"] is None:
            raise NotVisible()
        replaced = None
        if replaced_id is not None:
            previous = conn.execute(
                """SELECT v.id, d.name FROM versions AS v
                   LEFT JOIN device_sessions AS d ON d.id = v.device_session_id
                   WHERE v.id = ? AND v.node_id = ? AND v.kind = 'file'""",
                (replaced_id, node["id"]),
            ).fetchone()
            if previous is not None:
                replaced = ReplacedVersion(previous["id"], previous["name"])
        return CommitResult(
            node_rows.node_view(result_node),
            version_id, replaced,
        )

    @staticmethod
    def _version(conn: sqlite3.Connection, node_id: str, version_id: str) -> sqlite3.Row:
        row = conn.execute(
            "SELECT * FROM versions WHERE id = ? AND node_id = ? AND kind = 'file'",
            (version_id, node_id),
        ).fetchone()
        if row is None:
            raise NotVisible()
        return row

    @staticmethod
    def _find_upload(conn: sqlite3.Connection, key: tuple[str, str]) -> sqlite3.Row | None:
        return conn.execute(
            "SELECT * FROM uploads WHERE device_session_id = ? AND intent_id = ?", key,
        ).fetchone()

    @classmethod
    def _require_upload(
        cls, conn: sqlite3.Connection, user_id: str, session_id: str, upload_id: str,
    ) -> tuple[sqlite3.Row, sqlite3.Row]:
        upload = conn.execute("SELECT * FROM uploads WHERE id = ?", (upload_id,)).fetchone()
        if upload is None or upload["user_id"] != user_id or upload["device_session_id"] != session_id:
            raise NotVisible()
        node = cls._require_file(conn, user_id, upload["node_id"], Permission.WRITE, allow_trashed=True)
        if node["vault_id"] != upload["vault_id"]:
            raise NotVisible()
        return upload, node

    @staticmethod
    def _require_file(
        conn: sqlite3.Connection, user_id: str, node_id: str, need: Permission,
        *, allow_trashed: bool = False,
    ) -> sqlite3.Row:
        node = policy.require_node(conn, user_id, node_id, need, allow_trashed=allow_trashed)
        if node["kind"] != "file" or node["mount_root_id"] is not None:
            raise NotVisible()
        return node

    @staticmethod
    def _piece_count(size: int) -> int:
        return (size + PIECE_BYTES - 1) // PIECE_BYTES

    @staticmethod
    def _valid_thumbnail(data: bytes, content_type: str) -> bool:
        if len(data) > _MAX_THUMBNAIL_BYTES:
            return False
        if content_type == "image/jpeg":
            return data.startswith(b"\xff\xd8\xff")
        if content_type == "image/webp":
            return len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP"
        return False

    @classmethod
    def _missing(cls, upload: sqlite3.Row) -> list[int]:
        received = set(json.loads(upload["received_json"]))
        return [i for i in range(cls._piece_count(upload["size"])) if i not in received]
