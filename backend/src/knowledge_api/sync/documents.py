"""Merged Yjs document storage and text snapshot versions."""

from __future__ import annotations

import hashlib
import json
import secrets
import sqlite3
from dataclasses import asdict, dataclass
from datetime import datetime, timedelta
from typing import Literal, TypeAlias, cast

from pycrdt import Doc, Text

from knowledge_api.clock import Clock, format_utc
from knowledge_api.db import Database

from .blobs import BlobStore
from . import quota
from .feed_notify import FeedNotifier
from .feed_store import write_event
from .policy import NotVisible, Permission, require_node, require_write_session

SnapshotReason: TypeAlias = Literal[
    "idle",
    "interval",
    "before-restore",
    "restored",
]
_SNAPSHOT_REASONS = frozenset(
    {"idle", "interval", "before-restore", "restored"}
)


class InvalidDocument(Exception):
    """The supplied or stored bytes are not a valid Yjs document state."""


@dataclass(frozen=True)
class Editor:
    user_id: str
    session_id: str


@dataclass(frozen=True)
class VersionView:
    id: str
    created_at: str
    reason: SnapshotReason
    size: int
    author_display_name: str | None


class DocumentService:
    def __init__(
        self,
        db: Database,
        blobs: BlobStore,
        clock: Clock,
        notifier: FeedNotifier,
    ) -> None:
        self._db = db
        self._blobs = blobs
        self._clock = clock
        self._notifier = notifier

    def load(self, node_id: str) -> bytes | None:
        """Return the merged state for a live note, concealing every other node."""

        with self._db.connect() as conn:
            row = conn.execute(
                """SELECT d.state, d.changed_at
                   FROM documents AS d
                   JOIN nodes AS n ON n.id = d.node_id
                   WHERE d.node_id = ? AND n.kind = 'note'
                     AND n.deleted_at IS NULL""",
                (node_id,),
            ).fetchone()
        if row is None:
            return None
        if row["changed_at"] is None:
            return b""
        return bytes(row["state"])

    def store(
        self,
        node_id: str,
        state: bytes,
        editors: list[Editor],
        snapshot: Literal["before-restore"] | None = None,
        *,
        restore: Editor | None = None,
    ) -> bool:
        """Merge relay state, optionally forcing a live-note snapshot atomically."""

        publish: tuple[str, int] | None = None
        with self._db.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            if restore is not None:
                require_write_session(conn, restore.user_id, restore.session_id,
                                      node_id, format_utc(self._clock.now()))
            row = conn.execute(
                """SELECT d.*, n.vault_id, n.deleted_at
                   FROM documents AS d
                   JOIN nodes AS n ON n.id = d.node_id
                   WHERE d.node_id = ? AND n.kind = 'note'""",
                (node_id,),
            ).fetchone()
            if row is None or (snapshot is not None and row["deleted_at"] is not None):
                return False

            doc = self._merged_doc(bytes(row["state"]), state)
            text = self._text(doc)
            encoded_text = text.encode("utf-8")
            text_sha256 = hashlib.sha256(encoded_text).hexdigest()
            merged_state = bytes(doc.get_update())
            now_value = self._clock.now()
            now = format_utc(now_value)

            conn.execute(
                "UPDATE documents SET state = ?, updated_at = ? WHERE node_id = ?",
                (merged_state, now, node_id),
            )
            text_changed = text_sha256 != row["text_sha256"]
            pending = self._decode_editors(row["pending_editors_json"])
            if text_changed:
                pending.extend(editors)
                conn.execute(
                    """UPDATE documents
                       SET text_sha256 = ?, text_size = ?, changed_at = ?,
                           pending_editors_json = ?
                       WHERE node_id = ?""",
                    (
                        text_sha256,
                        len(encoded_text),
                        now,
                        self._encode_editors(pending),
                        node_id,
                    ),
                )
                sequence = write_event(
                    conn, row["vault_id"], node_id, "note.content", now
                )
                publish = (row["vault_id"], sequence)

            if snapshot is not None:
                newest = conn.execute(
                    """SELECT reason, sha256 FROM versions
                       WHERE node_id = ? AND kind = 'text'
                       ORDER BY created_at DESC, rowid DESC
                       LIMIT 1""",
                    (node_id,),
                ).fetchone()
                duplicate_before_restore = (
                    newest is not None
                    and newest["reason"] == "before-restore"
                    and newest["sha256"] == text_sha256
                )
                if not duplicate_before_restore:
                    self.snapshot(conn, node_id, snapshot, force=True)
            elif self._interval_due(row["last_snapshot_at"], now_value):
                author = self._single_editor(pending)
                self.snapshot(
                    conn,
                    node_id,
                    "interval",
                    author_user_id=None if author is None else author.user_id,
                    session_id=None if author is None else author.session_id,
                )

        if publish is not None:
            self._notifier.publish(*publish)
        return True

    def current_text(self, node_id: str) -> str:
        with self._db.connect() as conn:
            row = conn.execute(
                """SELECT d.state
                   FROM documents AS d
                   JOIN nodes AS n ON n.id = d.node_id
                   WHERE d.node_id = ? AND n.kind = 'note'
                     AND n.deleted_at IS NULL""",
                (node_id,),
            ).fetchone()
        if row is None:
            raise InvalidDocument("node is not a live note")
        return self._text(self._doc_from_state(bytes(row["state"])))

    def list_versions(self, user_id: str, node_id: str) -> list[VersionView]:
        with self._db.connect() as conn:
            self._require_live_note(conn, user_id, node_id)
            rows = conn.execute(
                """SELECT v.id, v.created_at, v.reason, v.size,
                          CASE WHEN u.status <> 'deleted' THEN u.display_name END
                              AS author_display_name
                   FROM versions AS v
                   LEFT JOIN users AS u ON u.id = v.author_user_id
                   WHERE v.node_id = ?
                   ORDER BY v.created_at DESC, v.id DESC""",
                (node_id,),
            ).fetchall()
        return [
            VersionView(
                id=row["id"],
                created_at=row["created_at"],
                reason=cast(SnapshotReason, row["reason"]),
                size=row["size"],
                author_display_name=row["author_display_name"],
            )
            for row in rows
        ]

    def version_text(self, user_id: str, node_id: str, version_id: str) -> str:
        with self._db.connect() as conn:
            self._require_live_note(conn, user_id, node_id)
            row = conn.execute(
                """SELECT sha256 FROM versions
                   WHERE id = ? AND node_id = ?""",
                (version_id, node_id),
            ).fetchone()
        if row is None:
            raise NotVisible()
        return self._blobs.get(row["sha256"]).decode("utf-8")

    def snapshot(
        self,
        conn: sqlite3.Connection,
        node_id: str,
        reason: SnapshotReason,
        author_user_id: str | None = None,
        session_id: str | None = None,
        force: bool = False,
    ) -> str | None:
        """Store the current UTF-8 text as a version within ``conn``'s transaction."""

        if reason not in _SNAPSHOT_REASONS:
            raise ValueError("invalid snapshot reason")
        self._acquire_write_lock(conn, node_id)
        row = conn.execute(
            "SELECT state FROM documents WHERE node_id = ?",
            (node_id,),
        ).fetchone()
        if row is None:
            return None

        text = self._text(self._doc_from_state(bytes(row["state"])))
        return self._store_snapshot(
            conn,
            node_id,
            text,
            reason,
            author_user_id=author_user_id,
            session_id=session_id,
            force=force,
        )

    def record_restore(
        self,
        conn: sqlite3.Connection,
        node_id: str,
        previous_text: str,
        restored_text: str,
        *,
        author_user_id: str,
        session_id: str,
    ) -> tuple[str, str]:
        """Record both forced restore snapshots within the caller's transaction."""

        self._acquire_write_lock(conn, node_id)
        before_id = self._store_snapshot(
            conn,
            node_id,
            previous_text,
            "before-restore",
            author_user_id=author_user_id,
            session_id=session_id,
            force=True,
        )
        if before_id is None:
            raise NotVisible()
        restored_id = self._store_snapshot(
            conn,
            node_id,
            restored_text,
            "restored",
            author_user_id=author_user_id,
            session_id=session_id,
            force=True,
        )
        if restored_id is None:
            raise NotVisible()
        return before_id, restored_id

    def record_before_restore(
        self,
        conn: sqlite3.Connection,
        node_id: str,
        text: str,
        *,
        author_user_id: str,
        session_id: str,
    ) -> str:
        """Durably force the relay's flushed text before replacement starts."""

        self._acquire_write_lock(conn, node_id)
        version_id = self._store_snapshot(
            conn,
            node_id,
            text,
            "before-restore",
            author_user_id=author_user_id,
            session_id=session_id,
            force=True,
        )
        if version_id is None:
            raise NotVisible()
        return version_id

    def finalize_restore(
        self,
        conn: sqlite3.Connection,
        node_id: str,
        flushed_text: str,
        previous_text: str,
        restored_text: str,
        *,
        before_version_id: str,
        author_user_id: str,
        session_id: str,
    ) -> tuple[str | None, str]:
        """Record an intervening preimage, if any, and the restore result."""

        self._acquire_write_lock(conn, node_id)
        intervening_id = None
        if previous_text != flushed_text:
            matching = conn.execute(
                """SELECT id FROM versions WHERE node_id = ? AND kind = 'text'
                   AND reason = 'before-restore' AND sha256 = ?
                   AND rowid >= (SELECT rowid FROM versions WHERE id = ? AND node_id = ?)
                   ORDER BY rowid DESC LIMIT 1""",
                (node_id, hashlib.sha256(previous_text.encode("utf-8")).hexdigest(), before_version_id, node_id),
            ).fetchone()
            intervening_id = matching["id"] if matching is not None else self._store_snapshot(
                conn,
                node_id,
                previous_text,
                "before-restore",
                author_user_id=author_user_id,
                session_id=session_id,
                force=True,
            )
            if intervening_id is None:
                raise NotVisible()
        restored_id = self._store_snapshot(
            conn,
            node_id,
            restored_text,
            "restored",
            author_user_id=author_user_id,
            session_id=session_id,
            force=True,
        )
        if restored_id is None:
            raise NotVisible()
        return intervening_id, restored_id

    def _store_snapshot(
        self,
        conn: sqlite3.Connection,
        node_id: str,
        text: str,
        reason: SnapshotReason,
        *,
        author_user_id: str | None,
        session_id: str | None,
        force: bool,
    ) -> str | None:
        row = conn.execute(
            """SELECT last_snapshot_sha256, pending_editors_json
               FROM documents WHERE node_id = ?""",
            (node_id,),
        ).fetchone()
        if row is None:
            return None

        data = text.encode("utf-8")
        sha256 = hashlib.sha256(data).hexdigest()
        if not force and sha256 == row["last_snapshot_sha256"]:
            return None

        if author_user_id is None and session_id is None:
            author = self._single_editor(
                self._decode_editors(row["pending_editors_json"])
            )
            if author is not None:
                author_user_id = author.user_id
                session_id = author.session_id

        stored_sha256 = self._blobs.put(data)
        if stored_sha256 != sha256:
            raise InvalidDocument("blob store returned the wrong content address")
        now = format_utc(self._clock.now())
        conn.execute(
            """INSERT OR IGNORE INTO blobs(sha256, size, created_at)
               VALUES (?, ?, ?)""",
            (sha256, len(data), now),
        )
        version_id = secrets.token_hex(16)
        conn.execute(
            """INSERT INTO versions
               (id, node_id, created_at, reason, author_user_id,
                device_session_id, sha256, size)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
            (
                version_id,
                node_id,
                now,
                reason,
                author_user_id,
                session_id,
                sha256,
                len(data),
            ),
        )
        conn.execute(
            """UPDATE documents
               SET last_snapshot_at = ?, last_snapshot_sha256 = ?,
                   pending_editors_json = '[]'
               WHERE node_id = ?""",
            (now, sha256, node_id),
        )
        owner = conn.execute(
            """SELECT v.owner_id FROM nodes AS n JOIN vaults AS v ON v.id = n.vault_id
               WHERE n.id = ?""", (node_id,),
        ).fetchone()["owner_id"]
        quota.recompute(conn, owner)
        return version_id

    @staticmethod
    def _acquire_write_lock(conn: sqlite3.Connection, node_id: str) -> None:
        if not conn.in_transaction:
            conn.execute("BEGIN IMMEDIATE")
            return

        # A caller may have opened a deferred transaction. Force its promotion to
        # a writer before touching the blob store so GC cannot unlink this hash
        # between the physical write and the version insert.
        conn.execute(
            """UPDATE documents SET updated_at = updated_at
               WHERE node_id = ?""",
            (node_id,),
        )

    @staticmethod
    def _require_live_note(
        conn: sqlite3.Connection,
        user_id: str,
        node_id: str,
    ) -> sqlite3.Row:
        row = require_node(conn, user_id, node_id, Permission.READ)
        if row["kind"] != "note":
            raise NotVisible()
        return row

    @classmethod
    def _merged_doc(cls, stored: bytes, incoming: bytes) -> Doc:
        try:
            doc = Doc()
            if stored:
                doc.apply_update(stored)
            if incoming:
                doc.apply_update(incoming)
            cls._text(doc)
            return doc
        except Exception as exc:
            if isinstance(exc, InvalidDocument):
                raise
            raise InvalidDocument("invalid Yjs document state") from exc

    @classmethod
    def _doc_from_state(cls, state: bytes) -> Doc:
        try:
            doc = Doc()
            if state:
                doc.apply_update(state)
            cls._text(doc)
            return doc
        except Exception as exc:
            if isinstance(exc, InvalidDocument):
                raise
            raise InvalidDocument("invalid Yjs document state") from exc

    @staticmethod
    def _text(doc: Doc) -> str:
        try:
            return str(doc.get("content", type=Text))
        except Exception as exc:
            raise InvalidDocument("Yjs content root is not text") from exc

    @staticmethod
    def _interval_due(last_snapshot_at: str | None, now: datetime) -> bool:
        if last_snapshot_at is None:
            return True
        last = datetime.fromisoformat(last_snapshot_at.replace("Z", "+00:00"))
        return now - last > timedelta(seconds=600)

    @staticmethod
    def _decode_editors(encoded: str) -> list[Editor]:
        try:
            values = json.loads(encoded)
            return [
                Editor(user_id=value["user_id"], session_id=value["session_id"])
                for value in values
            ]
        except (KeyError, TypeError, ValueError) as exc:
            raise InvalidDocument("invalid pending editor metadata") from exc

    @staticmethod
    def _encode_editors(editors: list[Editor]) -> str:
        return json.dumps(
            [asdict(editor) for editor in editors],
            sort_keys=True,
            separators=(",", ":"),
        )

    @staticmethod
    def _single_editor(editors: list[Editor]) -> Editor | None:
        unique = {(editor.user_id, editor.session_id) for editor in editors}
        if len(unique) != 1:
            return None
        user_id, session_id = unique.pop()
        return Editor(user_id, session_id)
