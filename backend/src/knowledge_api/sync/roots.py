"""Root lifecycle, root trash, and client-revision compatibility policy."""

from __future__ import annotations

import re
import sqlite3
from datetime import timedelta
from typing import Any, cast

from knowledge_api.audit import AuditLog
from knowledge_api.clock import Clock, format_utc
from knowledge_api.db import Database
from knowledge_api.errors import ApiError, ErrorCode

from .models import Root, RootKind
from .names import validate_name
from .policy import NotVisible, VaultRole, vault_role

_ID_RE = re.compile(r"[0-9a-f]{32}")


def require_root_revision(
    conn: sqlite3.Connection,
    root_id: str,
    revision: int,
) -> None:
    """Refuse a visible root whose compatibility floor exceeds the client."""

    row = conn.execute(
        "SELECT min_client_revision FROM vaults WHERE id = ?", (root_id,)
    ).fetchone()
    if row is not None and int(row["min_client_revision"]) > revision:
        raise ApiError(
            426,
            ErrorCode.UPDATE_REQUIRED,
            "Update Akashic Records to open this root",
        )


class RootService:
    def __init__(
        self,
        database: Database,
        clock: Clock,
        notifier: Any,
        account_feed: Any = None,
    ) -> None:
        self._db = database
        self._clock = clock
        self._notifier = notifier
        self._account_feed = account_feed
        self._audit = AuditLog(database, clock)

    def create_root(
        self,
        user_id: str,
        session_id: str,
        *,
        root_id: str,
        name: str,
        kind: RootKind,
    ) -> tuple[Root, bool]:
        self._validate_root(root_id, name, kind)
        now = format_utc(self._clock.now())
        notification: tuple[str, int] | None = None
        with self._db.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            existing = conn.execute(
                """SELECT v.id, v.name, v.kind, v.owner_id,
                          u.display_name AS owner_name
                   FROM vaults AS v
                   JOIN users AS u ON u.id = v.owner_id
                   WHERE v.id = ?""",
                (root_id,),
            ).fetchone()
            if existing is not None:
                if (
                    existing["owner_id"] != user_id
                    or existing["name"] != name
                    or existing["kind"] != kind
                    or vault_role(conn, user_id, root_id) is not VaultRole.OWNER
                ):
                    raise NotVisible()
                return self._root(existing, VaultRole.OWNER), False

            owner = conn.execute(
                """SELECT display_name FROM users
                   WHERE id = ? AND status = 'active'""",
                (user_id,),
            ).fetchone()
            if owner is None:
                raise NotVisible()
            minimum = 6 if kind == "file" else 0
            conn.execute(
                """INSERT INTO vaults
                   (id, owner_id, name, created_at, updated_at, kind,
                    min_client_revision)
                   VALUES (?, ?, ?, ?, ?, ?, ?)""",
                (root_id, user_id, name, now, now, kind, minimum),
            )
            self._audit.record(
                conn,
                action="root.created",
                actor_user_id=user_id,
                device_session_id=session_id,
                target_type="root",
                target_id=root_id,
            )
            notification = self._account_event(
                conn, user_id, "root.added", root_id
            )
        self._publish_account(notification)
        return Root(root_id, name, kind, VaultRole.OWNER, owner["display_name"]), True

    def list_roots(self, user_id: str) -> list[Root]:
        with self._db.connect() as conn:
            conn.execute("BEGIN")
            rows = conn.execute(
                """SELECT v.id, v.name, v.kind, u.display_name AS owner_name
                   FROM vaults AS v
                   JOIN users AS u ON u.id = v.owner_id
                   WHERE v.deleted_at IS NULL
                   ORDER BY v.name COLLATE NOCASE, v.id"""
            ).fetchall()
            roots = []
            for row in rows:
                role = vault_role(conn, user_id, row["id"])
                if role is not None:
                    roots.append(self._root(row, role))
            return roots

    def rename_root(self, user_id: str, root_id: str, name: str) -> Root:
        if validate_name(name) is not None:
            raise ValueError("invalid root name")
        now = format_utc(self._clock.now())
        notifications: list[tuple[str, int]] = []
        with self._db.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            role = vault_role(conn, user_id, root_id)
            if role not in (VaultRole.OWNER, VaultRole.MANAGER):
                raise NotVisible()
            row = conn.execute(
                """SELECT v.id, v.kind, u.display_name AS owner_name
                   FROM vaults AS v JOIN users AS u ON u.id = v.owner_id
                   WHERE v.id = ?""",
                (root_id,),
            ).fetchone()
            if row is None:
                raise NotVisible()
            conn.execute(
                "UPDATE vaults SET name = ?, updated_at = ? WHERE id = ?",
                (name, now, root_id),
            )
            self._audit.record(
                conn,
                action="root.renamed",
                actor_user_id=user_id,
                target_type="root",
                target_id=root_id,
            )
            notifications = self._account_events(
                conn, self._visible_users(conn, root_id), "root.updated", root_id
            )
            result = Root(root_id, name, row["kind"], role, row["owner_name"])
        self._publish_accounts(notifications)
        return result

    def trash_root(self, user_id: str, session_id: str, root_id: str) -> None:
        now_value = self._clock.now()
        now = format_utc(now_value)
        purge_after = format_utc(now_value + timedelta(days=30))
        notifications: list[tuple[str, int]] = []
        with self._db.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            if vault_role(conn, user_id, root_id) is not VaultRole.OWNER:
                raise NotVisible()
            visible_users = self._visible_users(conn, root_id)
            changed = conn.execute(
                """UPDATE vaults
                   SET deleted_at = ?, deleted_by_session = ?, purge_after = ?,
                       updated_at = ?
                   WHERE id = ? AND deleted_at IS NULL""",
                (now, session_id, purge_after, now, root_id),
            ).rowcount
            if changed != 1:
                raise NotVisible()
            self._enqueue_kicks(conn, root_id, now)
            self._audit.record(
                conn,
                action="root.trashed",
                actor_user_id=user_id,
                device_session_id=session_id,
                target_type="root",
                target_id=root_id,
            )
            notifications = self._account_events(
                conn, visible_users, "root.removed", root_id
            )
        self._publish_accounts(notifications)

    def restore_root(self, user_id: str, session_id: str, root_id: str) -> None:
        now = format_utc(self._clock.now())
        notifications: list[tuple[str, int]] = []
        with self._db.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute(
                """SELECT owner_id FROM vaults
                   WHERE id = ? AND deleted_at IS NOT NULL
                     AND julianday(purge_after) > julianday(?)""",
                (root_id, now),
            ).fetchone()
            if row is None or row["owner_id"] != user_id:
                raise NotVisible()
            conn.execute(
                """UPDATE vaults
                   SET deleted_at = NULL, deleted_by_session = NULL,
                       purge_after = NULL, updated_at = ?
                   WHERE id = ?""",
                (now, root_id),
            )
            self._enqueue_kicks(conn, root_id, now)
            self._audit.record(
                conn,
                action="root.restored",
                actor_user_id=user_id,
                device_session_id=session_id,
                target_type="root",
                target_id=root_id,
            )
            notifications = self._account_events(
                conn, self._visible_users(conn, root_id), "root.added", root_id
            )
        self._publish_accounts(notifications)

    def list_root_trash(self, user_id: str) -> list[Root]:
        with self._db.connect() as conn:
            rows = conn.execute(
                """SELECT v.id, v.name, v.kind, u.display_name AS owner_name
                   FROM vaults AS v
                   JOIN users AS u ON u.id = v.owner_id
                   WHERE v.owner_id = ? AND v.deleted_at IS NOT NULL
                   ORDER BY v.deleted_at DESC, v.id""",
                (user_id,),
            ).fetchall()
        return [self._root(row, VaultRole.OWNER) for row in rows]

    @staticmethod
    def _root(row: sqlite3.Row, role: VaultRole) -> Root:
        return Root(
            id=row["id"],
            name=row["name"],
            kind=cast(RootKind, row["kind"]),
            role=role,
            owner_name=row["owner_name"],
        )

    @staticmethod
    def _validate_root(root_id: str, name: str, kind: str) -> None:
        if _ID_RE.fullmatch(root_id) is None:
            raise ValueError("root id must be 32 lowercase hexadecimal characters")
        if validate_name(name) is not None:
            raise ValueError("invalid root name")
        if kind not in ("folder", "file"):
            raise ValueError("invalid root kind")

    @staticmethod
    def _visible_users(conn: sqlite3.Connection, root_id: str) -> list[str]:
        return [
            row["user_id"]
            for row in conn.execute(
                """SELECT user_id FROM (
                       SELECT v.owner_id AS user_id, 0 AS sort_order
                       FROM vaults AS v
                       JOIN users AS u ON u.id = v.owner_id
                       WHERE v.id = ? AND u.status = 'active'
                       UNION ALL
                       SELECT s.user_id, 1 AS sort_order
                       FROM vault_shares AS s
                       JOIN users AS u ON u.id = s.user_id
                       WHERE s.vault_id = ? AND s.status = 'active'
                         AND u.status = 'active'
                         AND s.user_id <> (
                             SELECT owner_id FROM vaults WHERE id = s.vault_id
                         )
                   )
                   WHERE user_id IS NOT NULL
                   ORDER BY sort_order, user_id""",
                (root_id, root_id),
            )
        ]

    def _account_event(
        self,
        conn: sqlite3.Connection,
        user_id: str,
        kind: str,
        root_id: str,
    ) -> tuple[str, int] | None:
        if self._account_feed is None:
            return None
        return user_id, self._account_feed.append(conn, user_id, kind, root_id)

    def _account_events(
        self,
        conn: sqlite3.Connection,
        user_ids: list[str],
        kind: str,
        root_id: str,
    ) -> list[tuple[str, int]]:
        return [
            notification
            for user_id in user_ids
            if (notification := self._account_event(conn, user_id, kind, root_id))
            is not None
        ]

    def _publish_account(self, notification: tuple[str, int] | None) -> None:
        if notification is not None:
            self._notifier.publish_account(*notification)

    def _publish_accounts(self, notifications: list[tuple[str, int]]) -> None:
        for notification in notifications:
            self._publish_account(notification)

    @staticmethod
    def _enqueue_kicks(conn: sqlite3.Connection, root_id: str, now: str) -> None:
        rows = conn.execute(
            """SELECT user_id FROM (
                   SELECT owner_id AS user_id, 0 AS sort_order
                   FROM vaults WHERE id = ?
                   UNION ALL
                   SELECT s.user_id, 1 AS sort_order
                   FROM vault_shares AS s
                   JOIN users AS u ON u.id = s.user_id
                   WHERE s.vault_id = ? AND s.status = 'active'
                     AND u.status = 'active'
               )
               WHERE user_id IS NOT NULL
               ORDER BY sort_order, user_id""",
            (root_id, root_id),
        ).fetchall()
        conn.executemany(
            """INSERT INTO kick_outbox
               (kind, target_id, created_at, next_attempt_at)
               VALUES ('user_root', ?, ?, ?)""",
            ((f"{row['user_id']}:{root_id}", now, now) for row in rows),
        )
