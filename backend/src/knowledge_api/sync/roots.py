"""Root lifecycle, root trash, and client-revision compatibility policy."""

from __future__ import annotations

import re
import sqlite3
from datetime import timedelta
from typing import Protocol

from knowledge_api.audit import AuditLog
from knowledge_api.clock import Clock, format_utc
from knowledge_api.db import Database
from knowledge_api.errors import ApiError, ErrorCode

from .account_feed import AccountFeedCoordinator
from .access_change import apply_access_change, capture_access
from .feed_store import write_event
from .models import Root, RootKind
from .names import name_key, validate_name
from .policy import NotVisible, VaultRole, vault_role, descendant_roots
from .root_projection import project_root

_ID_RE = re.compile(r"[0-9a-f]{32}")


class RootFeedPublisher(Protocol):
    def publish(self, root_id: str, seq: int) -> None: ...


def purge_roots(conn: sqlite3.Connection, root_ids: list[str]) -> int:
    """Purge a complete nested hierarchy at one immediate-FK statement boundary."""
    roots = set(root_ids)
    for root_id in root_ids:
        roots.update(descendant_roots(conn, root_id, include_trashed=True))
    if not roots:
        return 0
    ids = sorted(roots)
    marks = ",".join("?" for _ in ids)
    conn.execute(
        f"""DELETE FROM split_intents WHERE root_id IN ({marks})
            OR new_root_id IN ({marks})
            OR node_id IN (SELECT id FROM nodes WHERE vault_id IN ({marks}))""", ids * 3,
    )
    return conn.execute(f"DELETE FROM vaults WHERE id IN ({marks})", ids).rowcount


def rename_root_nodes(
    conn: sqlite3.Connection, root_id: str, name: str, now: str,
    *, file_node_id: str | None = None,
) -> list[tuple[str, int]]:
    """Rename the root and file node, resolving mount names in the parent's scope."""
    root = conn.execute("SELECT * FROM vaults WHERE id = ?", (root_id,)).fetchone()
    nodes = []
    if root["mount_node_id"] is not None:
        mount = conn.execute("SELECT * FROM nodes WHERE id = ?", (root["mount_node_id"],)).fetchone()
        # A caller reaching the root directly may not see the parent namespace.
        # Tree renames through the parent already check their own collisions.
        mount_name = available_node_name(
            conn, mount["vault_id"], mount["parent_id"], name, exclude_id=mount["id"], keep_both=True,
        )
        nodes.append((mount, mount_name))
    if root["kind"] == "file":
        # Tree operations already identify the file being renamed. Earlier
        # operations in their batch may have created another node in this root.
        files = conn.execute(
            """SELECT * FROM nodes WHERE vault_id = ? AND parent_id IS NULL
               AND deleted_at IS NULL AND (? IS NULL OR id = ?)
               ORDER BY id LIMIT 2""", (root_id, file_node_id, file_node_id),
        ).fetchall()
        if len(files) != 1 or files[0]["kind"] not in ("note", "file"):
            raise RuntimeError("file root must contain exactly one live file node")
        nodes.extend((node, name) for node in files)
    notifications = []
    for node, node_name in nodes:
        if node["name"] == node_name:
            continue
        conn.execute(
            "UPDATE nodes SET name = ?, name_key = ?, revision = revision + 1, updated_at = ? WHERE id = ?",
            (node_name, name_key(node_name), now, node["id"]),
        )
        notifications.append((node["vault_id"], write_event(conn, node["vault_id"], node["id"], "node.upsert", now)))
    conn.execute("UPDATE vaults SET name = ?, updated_at = ? WHERE id = ?", (name, now, root_id))
    return notifications


def available_node_name(
    conn: sqlite3.Connection,
    vault_id: str,
    parent_id: str | None,
    original: str,
    *,
    exclude_id: str | None = None,
    keep_both: bool = False,
) -> str:
    """A free sibling name: the restore suffix, or plain keep-both numbering (` (2)`, ` (3)`, …)."""
    def available(candidate: str) -> bool:
        return conn.execute(
            """SELECT 1 FROM nodes WHERE vault_id = ? AND parent_id IS ?
               AND name_key = ? AND deleted_at IS NULL AND (? IS NULL OR id <> ?)""",
            (vault_id, parent_id, name_key(candidate), exclude_id, exclude_id),
        ).fetchone() is None

    if validate_name(original) is not None:
        raise ValueError("stored node has an invalid name")
    if available(original):
        return original
    dot = original.rfind(".")
    if dot <= 0:
        stem, extension = original, ""
    else:
        stem, extension = original[:dot], original[dot:]
    number = 2 if keep_both else 1
    while True:
        if keep_both:
            suffix = f" ({number})"
        else:
            suffix = " (restored)" if number == 1 else f" (restored {number})"
        candidate_extension = extension
        stem_budget = 255 - len((suffix + candidate_extension).encode("utf-8"))
        if stem_budget < 0:
            # A long last-dot suffix cannot fit alongside the collision marker.
            # Treat it as part of the stem to keep the name representable.
            candidate_extension = ""
            stem_budget = 255 - len(suffix.encode("utf-8"))
            candidate_stem = _truncate_utf8(original, stem_budget)
        else:
            candidate_stem = _truncate_utf8(stem, stem_budget)
        candidate = f"{candidate_stem}{suffix}{candidate_extension}"
        if validate_name(candidate) is not None:
            raise ValueError("could not construct a valid restore name")
        if available(candidate):
            return candidate
        number += 1


def _truncate_utf8(value: str, budget: int) -> str:
    if budget <= 0:
        return ""
    used = 0
    result: list[str] = []
    for character in value:
        size = len(character.encode("utf-8"))
        if used + size > budget:
            break
        result.append(character)
        used += size
    return "".join(result)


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
                return project_root(conn, existing, VaultRole.OWNER, user_id), False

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
                    roots.append(project_root(conn, row, role, user_id))
            return roots

    def rename_root(self, user_id: str, root_id: str, name: str) -> Root:
        if validate_name(name) is not None:
            raise ValueError("invalid root name")
        now = format_utc(self._clock.now())
        notifications: list[tuple[str, int]] = []
        root_feed_notifications: list[tuple[str, int]] = []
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
            root_feed_notifications = rename_root_nodes(conn, root_id, name, now)
            self._audit.record(
                conn,
                action="root.renamed",
                actor_user_id=user_id,
                target_type="root",
                target_id=root_id,
            )
            notifications = self._account_events.append_many(
                conn, [user for user, root in capture_access(conn, [root_id]) if root == root_id],
                "root.updated", root_id,
            )
            result = project_root(
                conn,
                {**dict(row), "name": name},
                role,
                user_id,
            )
        if self._root_notifier is not None:
            for notification in root_feed_notifications:
                self._root_notifier.publish(*notification)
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
            if conn.execute("SELECT parent_root_id FROM vaults WHERE id = ?", (root_id,)).fetchone()[0] is not None:
                raise ApiError(409, ErrorCode.CONFLICT, "Use the mount to trash a nested root")
            before = capture_access(conn, [root_id])
            changed = conn.execute(
                """UPDATE vaults
                   SET deleted_at = ?, deleted_by_session = ?, purge_after = ?,
                       updated_at = ?
                   WHERE id = ? AND deleted_at IS NULL""",
                (now, session_id, purge_after, now, root_id),
            ).rowcount
            if changed != 1:
                raise NotVisible()
            self._audit.record(
                conn,
                action="root.trashed",
                actor_user_id=user_id,
                device_session_id=session_id,
                target_type="root",
                target_id=root_id,
            )
            notifications = apply_access_change(
                conn, before, capture_access(conn, [root_id]), now, self._account_events,
            )
        self._account_events.publish_many(notifications)

    def restore_root(self, user_id: str, session_id: str, root_id: str) -> None:
        now = format_utc(self._clock.now())
        notifications: list[tuple[str, int]] = []
        with self._db.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            nested = conn.execute("SELECT owner_id, parent_root_id FROM vaults WHERE id = ?", (root_id,)).fetchone()
            if nested is not None and nested["owner_id"] == user_id and nested["parent_root_id"] is not None:
                raise ApiError(409, ErrorCode.CONFLICT, "Use the mount to restore a nested root")
            row = conn.execute(
                """SELECT owner_id FROM vaults
                   WHERE id = ? AND deleted_at IS NOT NULL
                     AND trash_batch IS NULL
                     AND julianday(purge_after) > julianday(?)""",
                (root_id, now),
            ).fetchone()
            if row is None or row["owner_id"] != user_id:
                raise NotVisible()
            before = capture_access(conn, [root_id])
            conn.execute(
                """UPDATE vaults
                   SET deleted_at = NULL, deleted_by_session = NULL,
                       purge_after = NULL, updated_at = ?
                   WHERE id = ?""",
                (now, root_id),
            )
            self._audit.record(
                conn,
                action="root.restored",
                actor_user_id=user_id,
                device_session_id=session_id,
                target_type="root",
                target_id=root_id,
            )
            notifications = apply_access_change(
                conn, before, capture_access(conn, [root_id]), now, self._account_events,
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
                     AND v.trash_batch IS NULL
                   ORDER BY v.deleted_at DESC, v.id""",
                (user_id,),
            ).fetchall()
            return [
                project_root(conn, row, VaultRole.OWNER, user_id) for row in rows
            ]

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
