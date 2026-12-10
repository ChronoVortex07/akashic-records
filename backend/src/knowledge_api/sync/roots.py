"""Root lifecycle, root trash, and client-revision compatibility policy."""

from __future__ import annotations

import re
import sqlite3
from datetime import timedelta
from typing import Protocol, cast

from knowledge_api.audit import AuditLog
from knowledge_api.clock import Clock, format_utc
from knowledge_api.db import Database
from knowledge_api.errors import ApiError, ErrorCode

from .account_feed import AccountFeedCoordinator
from .feed_store import write_event
from .models import Root, RootKind, RootParent
from .names import name_key, validate_name
from .policy import NotVisible, VaultRole, vault_role

_ID_RE = re.compile(r"[0-9a-f]{32}")


class RootFeedPublisher(Protocol):
    def publish(self, root_id: str, seq: int) -> None: ...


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
        account_events: AccountFeedCoordinator | None = None,
        root_notifier: RootFeedPublisher | None = None,
    ) -> None:
        self._db = database
        self._clock = clock
        self._account_events = account_events or AccountFeedCoordinator()
        self._root_notifier = root_notifier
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
        return self._create_root(
            user_id,
            session_id,
            root_id=root_id,
            name=name,
            kind=kind,
            legacy_compatibility=False,
        )

    def create_legacy_root(
        self,
        user_id: str,
        session_id: str,
        *,
        root_id: str,
        name: str,
    ) -> tuple[Root, bool]:
        """Create a folder root while preserving legacy retry-name semantics."""

        return self._create_root(
            user_id,
            session_id,
            root_id=root_id,
            name=name,
            kind="folder",
            legacy_compatibility=True,
        )

    def _create_root(
        self,
        user_id: str,
        session_id: str,
        *,
        root_id: str,
        name: str,
        kind: RootKind,
        legacy_compatibility: bool,
    ) -> tuple[Root, bool]:
        self._validate_root(
            root_id,
            name,
            kind,
            enforce_name_rules=not legacy_compatibility,
        )
        now = format_utc(self._clock.now())
        notification: tuple[str, int] | None = None
        with self._db.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            existing = conn.execute(
                """SELECT v.id, v.name, v.kind, v.owner_id,
                          v.parent_root_id, v.mount_node_id,
                          u.display_name AS owner_name,
                          c.lead_root_id
                   FROM vaults AS v
                   JOIN users AS u ON u.id = v.owner_id
                   LEFT JOIN companions AS c ON c.root_id = v.id
                   WHERE v.id = ?""",
                (root_id,),
            ).fetchone()
            if existing is not None:
                if (
                    existing["owner_id"] != user_id
                    or existing["kind"] != kind
                    or (
                        not legacy_compatibility
                        and existing["name"] != name
                    )
                    or vault_role(conn, user_id, root_id) is not VaultRole.OWNER
                ):
                    raise NotVisible()
                return self._root(conn, existing, VaultRole.OWNER, user_id), False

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
            notification = self._account_events.append(
                conn, user_id, "root.added", root_id
            )
        self._account_events.publish(notification)
        return Root(root_id, name, kind, VaultRole.OWNER, owner["display_name"]), True

    def list_roots(self, user_id: str, client_revision: int) -> list[Root]:
        with self._db.connect() as conn:
            conn.execute("BEGIN")
            rows = conn.execute(
                """SELECT v.id, v.name, v.kind,
                          v.parent_root_id, v.mount_node_id,
                          u.display_name AS owner_name,
                          c.lead_root_id
                   FROM vaults AS v
                   JOIN users AS u ON u.id = v.owner_id
                   LEFT JOIN companions AS c ON c.root_id = v.id
                   WHERE v.deleted_at IS NULL
                     AND (? >= 7 OR v.parent_root_id IS NULL)
                   ORDER BY v.name COLLATE NOCASE, v.id""",
                (client_revision,),
            ).fetchall()
            roots = []
            for row in rows:
                role = vault_role(conn, user_id, row["id"])
                if role is not None:
                    roots.append(self._root(conn, row, role, user_id))
            return roots

    def rename_root(self, user_id: str, root_id: str, name: str) -> Root:
        if validate_name(name) is not None:
            raise ValueError("invalid root name")
        now = format_utc(self._clock.now())
        notifications: list[tuple[str, int]] = []
        root_feed_notification: tuple[str, int] | None = None
        with self._db.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            role = vault_role(conn, user_id, root_id)
            if role not in (VaultRole.OWNER, VaultRole.MANAGER):
                raise NotVisible()
            row = conn.execute(
                """SELECT v.id, v.kind, v.parent_root_id, v.mount_node_id,
                          u.display_name AS owner_name, c.lead_root_id
                   FROM vaults AS v
                   JOIN users AS u ON u.id = v.owner_id
                   LEFT JOIN companions AS c ON c.root_id = v.id
                   WHERE v.id = ?""",
                (root_id,),
            ).fetchone()
            if row is None:
                raise NotVisible()
            if row["kind"] == "file":
                nodes = conn.execute(
                    """SELECT id, kind FROM nodes
                       WHERE vault_id = ? AND parent_id IS NULL
                         AND deleted_at IS NULL
                       ORDER BY id LIMIT 2""",
                    (root_id,),
                ).fetchall()
                if len(nodes) != 1 or nodes[0]["kind"] not in ("note", "file"):
                    raise RuntimeError(
                        "file root must contain exactly one live file node"
                    )
                node_id = nodes[0]["id"]
                conn.execute(
                    """UPDATE nodes
                       SET name = ?, name_key = ?, revision = revision + 1,
                           updated_at = ?
                       WHERE id = ? AND vault_id = ?""",
                    (name, name_key(name), now, node_id, root_id),
                )
                root_feed_notification = (
                    root_id,
                    write_event(
                        conn,
                        root_id,
                        node_id,
                        "node.upsert",
                        now,
                    ),
                )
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
            notifications = self._account_events.append_visible(
                conn, "root.updated", root_id
            )
            result = self._root(
                conn,
                {**dict(row), "name": name},
                role,
                user_id,
            )
        if root_feed_notification is not None and self._root_notifier is not None:
            self._root_notifier.publish(*root_feed_notification)
        self._account_events.publish_many(notifications)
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
            visible_users = self._account_events.visible_users(conn, root_id)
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
            notifications = self._account_events.append_many(
                conn, visible_users, "root.removed", root_id
            )
        self._account_events.publish_many(notifications)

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
            notifications = self._account_events.append_visible(
                conn, "root.added", root_id
            )
        self._account_events.publish_many(notifications)

    def list_root_trash(self, user_id: str) -> list[Root]:
        with self._db.connect() as conn:
            rows = conn.execute(
                """SELECT v.id, v.name, v.kind,
                          v.parent_root_id, v.mount_node_id,
                          u.display_name AS owner_name, c.lead_root_id
                   FROM vaults AS v
                   JOIN users AS u ON u.id = v.owner_id
                   LEFT JOIN companions AS c ON c.root_id = v.id
                   WHERE v.owner_id = ? AND v.deleted_at IS NOT NULL
                   ORDER BY v.deleted_at DESC, v.id""",
                (user_id,),
            ).fetchall()
            return [
                self._root(conn, row, VaultRole.OWNER, user_id) for row in rows
            ]

    @staticmethod
    def _root(
        conn: sqlite3.Connection,
        row: sqlite3.Row | dict[str, object],
        role: VaultRole,
        user_id: str,
    ) -> Root:
        parent = None
        parent_root_id = cast(str | None, row["parent_root_id"])
        mount_node_id = cast(str | None, row["mount_node_id"])
        if (
            parent_root_id is not None
            and mount_node_id is not None
            and vault_role(conn, user_id, parent_root_id) is not None
        ):
            parent = RootParent(parent_root_id, mount_node_id)
        lead_root_id = cast(str | None, row["lead_root_id"])
        if (
            lead_root_id is not None
            and vault_role(conn, user_id, lead_root_id) is None
        ):
            lead_root_id = None
        return Root(
            id=cast(str, row["id"]),
            name=cast(str, row["name"]),
            kind=cast(RootKind, row["kind"]),
            role=role,
            owner_name=cast(str, row["owner_name"]),
            parent=parent,
            lead_root_id=lead_root_id,
        )

    @staticmethod
    def _validate_root(
        root_id: str,
        name: str,
        kind: str,
        *,
        enforce_name_rules: bool = True,
    ) -> None:
        if _ID_RE.fullmatch(root_id) is None:
            raise ValueError("root id must be 32 lowercase hexadecimal characters")
        if enforce_name_rules and validate_name(name) is not None:
            raise ValueError("invalid root name")
        if kind not in ("folder", "file"):
            raise ValueError("invalid root kind")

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
