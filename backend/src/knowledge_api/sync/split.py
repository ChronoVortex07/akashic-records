"""Split an item into a nested root without deleting or copying its content."""

from __future__ import annotations

import re
import secrets
import sqlite3

from knowledge_api.audit import AuditLog
from knowledge_api.clock import Clock, format_utc
from knowledge_api.db import Database
from knowledge_api.errors import ApiError, ErrorCode

from . import policy
from .access_change import apply_access_change, capture_access
from .account_feed import AccountFeedCoordinator
from .feed_store import write_event
from .models import Root
from .root_projection import project_root
from .roots import RootFeedPublisher


class SplitService:
    def __init__(
        self, database: Database, clock: Clock,
        account_events: AccountFeedCoordinator, root_notifier: RootFeedPublisher,
    ) -> None:
        self._db = database
        self._clock = clock
        self._account_events = account_events
        self._root_notifier = root_notifier
        self._audit = AuditLog(database, clock)

    def split(
        self, user_id: str, session_id: str, *, root_id: str, node_id: str,
        new_root_id: str, intent_id: str,
    ) -> Root:
        for value in (root_id, node_id, new_root_id, intent_id):
            if re.fullmatch(r"[0-9a-f]{32}", value) is None:
                raise ValueError("invalid split id")
        now = format_utc(self._clock.now())
        with self._db.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            intent = conn.execute(
                "SELECT user_id, root_id, node_id, new_root_id FROM split_intents WHERE intent_id = ?",
                (intent_id,),
            ).fetchone()
            if intent is not None and tuple(intent) != (user_id, root_id, node_id, new_root_id):
                raise ApiError(409, ErrorCode.CONFLICT, "Split intent already used")
            policy.require(conn, user_id, root_id, policy.Permission.SHARE)
            if intent is not None:
                return self._root(conn, user_id, new_root_id)
            parent = conn.execute("SELECT * FROM vaults WHERE id = ?", (root_id,)).fetchone()
            node = conn.execute(
                """SELECT * FROM nodes WHERE id = ? AND vault_id = ?
                   AND deleted_at IS NULL AND mount_root_id IS NULL""",
                (node_id, root_id),
            ).fetchone()
            if parent["kind"] != "folder" or node is None:
                raise policy.NotVisible()
            if conn.execute("SELECT 1 FROM vaults WHERE id = ?", (new_root_id,)).fetchone():
                raise ApiError(409, ErrorCode.CONFLICT, "Root id already used")
            subtree = conn.execute(
                """WITH RECURSIVE subtree(id) AS (
                       SELECT id FROM nodes WHERE id = ? AND vault_id = ?
                       UNION
                       SELECT n.id FROM nodes AS n JOIN subtree AS s
                       ON (CASE WHEN n.trash_root = 1 THEN n.original_parent_id ELSE n.parent_id END) = s.id
                       WHERE n.vault_id = ?
                   ) SELECT n.* FROM nodes AS n JOIN subtree AS s ON n.id = s.id""",
                (node_id, root_id, root_id),
            ).fetchall()
            reparented = [row["mount_root_id"] for row in subtree if row["mount_root_id"] is not None]
            deepest = policy.nesting_depth(conn, root_id)
            for nested in reparented:
                for descendant in [nested, *policy.descendant_roots(conn, nested, include_trashed=True)]:
                    deepest = max(deepest, policy.nesting_depth(conn, descendant))
                    owner = conn.execute("SELECT owner_id FROM vaults WHERE id = ?", (descendant,)).fetchone()
                    if owner["owner_id"] != parent["owner_id"]:
                        raise RuntimeError("nested roots must share one owner")
            if deepest + 1 > 8:
                raise ApiError(409, ErrorCode.TOO_DEEP, "Root nesting limit reached")
            ids = [row["id"] for row in subtree]
            placeholders = ",".join("?" for _ in ids)
            if conn.execute(
                f"""SELECT 1 FROM uploads WHERE node_id IN ({placeholders})
                    AND status IN ('open', 'committing') LIMIT 1""", ids,
            ).fetchone() is not None:
                raise ApiError(409, ErrorCode.SPLIT_BUSY, "Item is busy")

            before = capture_access(conn, [root_id])
            folder = node["kind"] == "folder"
            mount_id = node_id if folder else secrets.token_hex(16)
            conn.execute(
                """INSERT INTO vaults
                   (id, owner_id, name, kind, parent_root_id, mount_node_id,
                    min_client_revision, created_at, updated_at)
                   VALUES (?, ?, ?, ?, ?, ?, 7, ?, ?)""",
                (new_root_id, parent["owner_id"], node["name"], "folder" if folder else "file",
                 root_id, mount_id, now, now),
            )
            # The vault trigger initializes the new feed at zero. Its first
            # consumers bind from the snapshot; only the parent's mount is an event.
            moved = [row["id"] for row in subtree if not folder or row["id"] != node_id]
            if moved:
                marks = ",".join("?" for _ in moved)
                conn.execute(
                    f"""UPDATE nodes SET vault_id = ?,
                        parent_id = CASE WHEN parent_id = ? OR id = ? THEN NULL ELSE parent_id END,
                        original_parent_id = CASE WHEN original_parent_id = ? THEN NULL ELSE original_parent_id END
                        WHERE id IN ({marks})""",
                    (new_root_id, node_id, node_id, node_id, *moved),
                )
                conn.execute(
                    f"UPDATE uploads SET vault_id = ? WHERE node_id IN ({marks}) AND status = 'committed'",
                    (new_root_id, *moved),
                )
            if folder:
                conn.execute(
                    "UPDATE nodes SET mount_root_id = ?, revision = revision + 1, updated_at = ? WHERE id = ?",
                    (new_root_id, now, node_id),
                )
            else:
                conn.execute(
                    """INSERT INTO nodes
                       (id, vault_id, parent_id, name, name_key, kind, mount_root_id, created_at, updated_at)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                    (mount_id, root_id, node["parent_id"], node["name"], node["name_key"], node["kind"], new_root_id, now, now),
                )
            for nested in reparented:
                conn.execute("UPDATE vaults SET parent_root_id = ?, updated_at = ? WHERE id = ?", (new_root_id, now, nested))
            conn.execute(
                "UPDATE vaults SET min_client_revision = max(min_client_revision, 7), updated_at = ? WHERE id = ?",
                (now, root_id),
            )
            seq = write_event(conn, root_id, mount_id, "root.mounted", now)
            conn.execute(
                """INSERT INTO split_intents(intent_id, user_id, root_id, node_id, new_root_id, created_at)
                   VALUES (?, ?, ?, ?, ?, ?)""",
                (intent_id, user_id, root_id, node_id, new_root_id, now),
            )
            self._audit.record(conn, action="root.split", actor_user_id=user_id,
                               device_session_id=session_id, target_type="root", target_id=new_root_id)
            after = capture_access(conn, [root_id])
            notifications = apply_access_change(conn, before, after, now, self._account_events)
            for nested in reparented:
                notifications.extend(self._account_events.append_many(
                    conn, [user for user, root in after if root == nested], "root.updated", nested,
                ))
            result = self._root(conn, user_id, new_root_id)
        self._root_notifier.publish(root_id, seq)
        self._account_events.publish_many(notifications)
        return result

    @staticmethod
    def _root(conn: sqlite3.Connection, user_id: str, root_id: str) -> Root:
        role = policy.vault_role(conn, user_id, root_id)
        if role is None:
            raise policy.NotVisible()
        row = conn.execute(
            """SELECT v.*, u.display_name AS owner_name, c.lead_root_id
               FROM vaults v JOIN users u ON u.id = v.owner_id
               LEFT JOIN companions c ON c.root_id = v.id WHERE v.id = ?""", (root_id,),
        ).fetchone()
        return project_root(conn, row, role, user_id)
