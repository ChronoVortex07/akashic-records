"""Transactional vault, tree, trash, and change-feed operations."""

from __future__ import annotations

import json
import re
import secrets
import sqlite3
from datetime import timedelta
from typing import cast

from pycrdt import Doc

from knowledge_api.audit import AuditLog
from knowledge_api.clock import Clock, format_utc
from knowledge_api.db import Database

from . import node_rows, policy, quota
from .access_change import apply_access_change, capture_access
from .account_feed import AccountFeed, AccountFeedCoordinator, AccountFeedNotification
from .feed_notify import FeedNotifier
from .feed_store import current_sequence, write_event
from .models import (
    FileContent,
    FeedEvent,
    FeedKind,
    FeedPage,
    IncomingContent,
    MountView,
    NodeKind,
    NodeView,
    OpResult,
    OpStatus,
    TrashEntry,
    TreeOp,
    TreeSnapshot,
    Vault,
)
from .names import name_key, validate_name
from .policy import Permission, VaultRole
from .roots import purge_roots, rename_root_nodes

_ID_RE = re.compile(r"[0-9a-f]{32}")
_KINDS = frozenset({"folder", "note", "file"})
_EMPTY_DOCUMENT_STATE = bytes(Doc().get_update())


class TreeService:
    def __init__(
        self,
        db: Database,
        audit: AuditLog,
        clock: Clock,
        notifier: FeedNotifier,
    ) -> None:
        self._db = db
        self._audit = audit
        self._clock = clock
        self._notifier = notifier
        self._account_events = AccountFeedCoordinator(AccountFeed(db, clock), notifier)

    def create_vault(
        self,
        user_id: str,
        session_id: str,
        vault_id: str,
        name: str,
    ) -> tuple[Vault, bool]:
        self._validate_id(vault_id, "vault id")
        now = format_utc(self._clock.now())
        with self._db.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute(
                """SELECT v.id, v.name, u.display_name AS owner_name
                   FROM vaults AS v JOIN users AS u ON u.id = v.owner_id
                   WHERE v.id = ?""",
                (vault_id,),
            ).fetchone()
            if row is not None:
                if policy.vault_role(conn, user_id, vault_id) is not VaultRole.OWNER:
                    raise policy.NotVisible()
                return Vault(row["id"], row["name"], VaultRole.OWNER, row["owner_name"]), False

            owner_name = conn.execute(
                "SELECT display_name FROM users WHERE id = ?", (user_id,)
            ).fetchone()["display_name"]

            conn.execute(
                """INSERT INTO vaults(id, owner_id, name, created_at, updated_at)
                   VALUES (?, ?, ?, ?, ?)""",
                (vault_id, user_id, name, now, now),
            )
            self._audit.record(
                conn,
                action="vault.created",
                actor_user_id=user_id,
                device_session_id=session_id,
                target_type="vault",
                target_id=vault_id,
            )
        return Vault(vault_id, name, VaultRole.OWNER, owner_name), True

    def list_vaults(self, user_id: str, include_shared: bool = False) -> list[Vault]:
        with self._db.connect() as conn:
            conn.execute("BEGIN")
            rows = conn.execute(
                """SELECT v.id, v.name, u.display_name AS owner_name
                   FROM vaults AS v JOIN users AS u ON u.id = v.owner_id
                   WHERE v.deleted_at IS NULL
                     AND v.min_client_revision <= 5
                   ORDER BY v.name COLLATE NOCASE, v.id"""
            ).fetchall()
            visible: list[Vault] = []
            for row in rows:
                role = policy.vault_role(conn, user_id, row["id"])
                if role is VaultRole.OWNER or (include_shared and role is not None):
                    visible.append(Vault(row["id"], row["name"], role, row["owner_name"]))
        return visible

    def get_tree(self, user_id: str, vault_id: str) -> TreeSnapshot:
        with self._db.connect() as conn:
            conn.execute("BEGIN")
            policy.require(conn, user_id, vault_id, Permission.READ)
            seq = current_sequence(conn, vault_id)
            rows = conn.execute(
                f"""SELECT {node_rows.NODE_COLUMNS}
                   FROM nodes AS n
                   {node_rows.NODE_JOINS}
                   WHERE n.vault_id = ? AND n.deleted_at IS NULL
                   ORDER BY n.id""",
                (vault_id,),
            ).fetchall()
            by_id = {row["id"]: row for row in rows}

            def below_mount(row: sqlite3.Row) -> bool:
                parent_id = row["parent_id"]
                seen: set[str] = set()
                while parent_id is not None and parent_id not in seen:
                    seen.add(parent_id)
                    parent = by_id.get(parent_id)
                    if parent is None:
                        return False
                    if parent["mount_root_id"] is not None:
                        return True
                    parent_id = parent["parent_id"]
                return False

            nodes = [
                node_rows.node_view(row) for row in rows if not below_mount(row)
            ]
        return TreeSnapshot(int(seq), nodes)

    def apply_ops(
        self,
        user_id: str,
        session_id: str,
        vault_id: str,
        ops: list[TreeOp],
    ) -> list[OpResult]:
        published_seqs: list[int] = []
        root_notifications: list[tuple[str, int]] = []
        account_notifications: list[AccountFeedNotification] = []
        with self._db.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            policy.require(conn, user_id, vault_id, Permission.READ)
            results: list[OpResult] = []
            for op in ops:
                stored = conn.execute(
                    """SELECT result_json FROM tree_ops
                       WHERE device_session_id = ? AND op_id = ?""",
                    (session_id, op.op_id),
                ).fetchone()
                self._validate_op(op)
                moved = self._moved_result(conn, user_id, vault_id, op)
                if moved is not None and stored is not None:
                    results.append(moved)
                    continue
                if stored is not None:
                    receipt = self._decode_result(stored["result_json"])
                    # Redirects are hints, not completed mutations: re-evaluate
                    # them after another split, trash, or retry in the new root.
                    if receipt.status != "moved":
                        results.append(receipt)
                        continue
                policy.require(
                    conn,
                    user_id,
                    vault_id,
                    self._permission_for(op),
                )
                if moved is not None:
                    result, seqs = moved, []
                else:
                    result, seqs = self._apply_one(
                        conn, user_id, session_id, vault_id, op,
                        account_notifications, root_notifications,
                    )
                conn.execute(
                    """INSERT INTO tree_ops
                       (device_session_id, op_id, vault_id, result_json, created_at)
                       VALUES (?, ?, ?, ?, ?)
                       ON CONFLICT(device_session_id, op_id) DO UPDATE SET
                           vault_id = excluded.vault_id, result_json = excluded.result_json,
                           created_at = excluded.created_at""",
                    (
                        session_id,
                        op.op_id,
                        vault_id,
                        self._encode_result(result),
                        format_utc(self._clock.now()),
                    ),
                )
                results.append(result)
                published_seqs.extend(seqs)

        if published_seqs:
            self._notifier.publish(vault_id, max(published_seqs))
        for notification in root_notifications:
            self._notifier.publish(*notification)
        self._account_events.publish_many(account_notifications)
        return results

    @staticmethod
    def _moved_result(conn: sqlite3.Connection, user_id: str, vault_id: str, op: TreeOp) -> OpResult | None:
        node = conn.execute("SELECT vault_id FROM nodes WHERE id = ?", (op.node_id,)).fetchone()
        if node is not None and node["vault_id"] != vault_id:
            if (policy.vault_role(conn, user_id, node["vault_id"]) is not None
                    and vault_id in {row["id"] for row in policy.root_chain(conn, node["vault_id"])[1:]}):
                return OpResult(op.op_id, "moved", None, node["vault_id"])
        if op.type == "create" and op.parent_id is not None:
            parent = conn.execute(
                "SELECT vault_id, mount_root_id FROM nodes WHERE id = ? AND deleted_at IS NULL", (op.parent_id,),
            ).fetchone()
            if parent is not None:
                if (parent["vault_id"] == vault_id and parent["mount_root_id"] is not None
                        and policy.vault_role(conn, user_id, parent["mount_root_id"]) is not None):
                    return OpResult(op.op_id, "moved", None, parent["mount_root_id"])
                if (policy.vault_role(conn, user_id, parent["vault_id"]) is not None
                        and vault_id in {row["id"] for row in policy.root_chain(conn, parent["vault_id"])[1:]}):
                    return OpResult(op.op_id, "moved", None, parent["vault_id"])
        return None

    def list_trash(self, user_id: str, vault_id: str) -> list[TrashEntry]:
        with self._db.connect() as conn:
            policy.require(conn, user_id, vault_id, Permission.READ)
            rows = conn.execute(
                """SELECT id, name, kind, original_parent_id, deleted_at, purge_after
                   FROM nodes
                   WHERE vault_id = ? AND deleted_at IS NOT NULL AND trash_root = 1
                   ORDER BY deleted_at DESC, id""",
                (vault_id,),
            ).fetchall()
        return [
            TrashEntry(
                node_id=row["id"],
                name=row["name"],
                kind=cast(NodeKind, row["kind"]),
                original_parent_id=row["original_parent_id"],
                deleted_at=row["deleted_at"],
                purge_after=row["purge_after"],
            )
            for row in rows
        ]

    def empty_trash(
        self,
        user_id: str,
        session_id: str,
        vault_id: str,
    ) -> int:
        with self._db.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            policy.require(conn, user_id, vault_id, Permission.EMPTY_TRASH)
            owner_id = quota.vault_owner(conn, vault_id)
            nested_roots = [row["id"] for row in conn.execute(
                """SELECT id FROM vaults WHERE trash_batch IN (
                   SELECT trash_batch FROM nodes WHERE vault_id = ? AND deleted_at IS NOT NULL
                )""", (vault_id,),
            )]
            conn.execute(
                """DELETE FROM split_intents WHERE node_id IN (
                   SELECT id FROM nodes WHERE vault_id = ? AND deleted_at IS NOT NULL
                )""", (vault_id,),
            )
            purged = conn.execute(
                "DELETE FROM nodes WHERE vault_id = ? AND deleted_at IS NOT NULL",
                (vault_id,),
            ).rowcount
            purge_roots(conn, nested_roots)
            quota.recompute(conn, owner_id)
            self._audit.record(
                conn,
                action="trash.emptied",
                actor_user_id=user_id,
                device_session_id=session_id,
                target_type="vault",
                target_id=vault_id,
                details={"count": purged},
            )
        return purged

    def feed(
        self,
        user_id: str,
        vault_id: str,
        after: int,
        limit: int = 500,
    ) -> FeedPage:
        if after < 0:
            raise ValueError("feed cursor cannot be negative")
        if not 1 <= limit <= 500:
            raise ValueError("feed limit must be between 1 and 500")

        with self._db.connect() as conn:
            conn.execute("BEGIN")
            policy.require(conn, user_id, vault_id, Permission.READ)
            state = conn.execute(
                """SELECT sequence, prune_watermark
                   FROM vault_feed_state WHERE vault_id = ?""",
                (vault_id,),
            ).fetchone()
            if state is None:
                raise RuntimeError("vault feed state is missing")
            rows = conn.execute(
                """SELECT seq, kind, node_id FROM feed_events
                   WHERE vault_id = ? AND seq > ?
                   ORDER BY seq
                   LIMIT ?""",
                (vault_id, after, limit),
            ).fetchall()
            events: list[FeedEvent] = []
            for row in rows:
                node = None
                if row["kind"] in ("node.upsert", "root.mounted"):
                    node = self._get_live_node(conn, vault_id, row["node_id"])
                events.append(
                    FeedEvent(
                        seq=row["seq"],
                        kind=cast(FeedKind, row["kind"]),
                        node_id=row["node_id"],
                        node=node,
                    )
                )

        last_seq = events[-1].seq if events else after
        reset = after < int(state["prune_watermark"])
        return FeedPage(events, last_seq, reset)

    def _apply_one(
        self,
        conn: sqlite3.Connection,
        user_id: str,
        session_id: str,
        vault_id: str,
        op: TreeOp,
        account_notifications: list[AccountFeedNotification],
        root_notifications: list[tuple[str, int]],
    ) -> tuple[OpResult, list[int]]:
        if op.type == "create":
            return self._create_node(conn, vault_id, op)
        if op.type == "rename":
            return self._rename_node(conn, vault_id, op, account_notifications, root_notifications)
        if op.type == "move":
            return self._move_node(conn, vault_id, op)
        if op.type == "delete":
            return self._delete_node(conn, user_id, session_id, vault_id, op, account_notifications)
        if op.type == "restore":
            return self._restore_node(conn, user_id, session_id, vault_id, op, account_notifications, root_notifications)
        raise ValueError("unsupported tree operation")

    def _create_node(
        self,
        conn: sqlite3.Connection,
        vault_id: str,
        op: TreeOp,
    ) -> tuple[OpResult, list[int]]:
        existing = conn.execute(
            "SELECT * FROM nodes WHERE id = ?",
            (op.node_id,),
        ).fetchone()
        if existing is not None:
            if (
                existing["vault_id"] == vault_id
                and existing["deleted_at"] is None
                and existing["parent_id"] == op.parent_id
                and existing["name"] == op.name
                and existing["kind"] == op.kind
            ):
                node = self._get_live_node(conn, vault_id, op.node_id)
                assert node is not None
                return OpResult(op.op_id, "ok", node), []
            return OpResult(op.op_id, "conflict", None), []

        if op.name is None or validate_name(op.name) is not None:
            return OpResult(op.op_id, "invalid_name", None), []
        if op.kind not in _KINDS:
            raise ValueError("invalid node kind")
        if not self._valid_parent(conn, vault_id, op.parent_id):
            return OpResult(op.op_id, "invalid_parent", None), []
        collision = self._find_live_name(conn, vault_id, op.parent_id, op.name)
        if collision is not None:
            return OpResult(op.op_id, "name_taken", node_rows.node_view(collision)), []

        now = format_utc(self._clock.now())
        conn.execute(
            """INSERT INTO nodes
               (id, vault_id, parent_id, name, name_key, kind, revision,
                created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)""",
            (
                op.node_id,
                vault_id,
                op.parent_id,
                op.name,
                name_key(op.name),
                op.kind,
                now,
                now,
            ),
        )
        if op.kind == "note":
            conn.execute(
                """INSERT INTO documents(node_id, state, updated_at)
                   VALUES (?, ?, ?)""",
                (op.node_id, _EMPTY_DOCUMENT_STATE, now),
            )
        seq = self._write_feed(conn, vault_id, op.node_id, "node.upsert", now)
        node = self._get_live_node(conn, vault_id, op.node_id)
        assert node is not None
        return OpResult(op.op_id, "ok", node), [seq]

    def _rename_node(
        self,
        conn: sqlite3.Connection,
        vault_id: str,
        op: TreeOp,
        account_notifications: list[AccountFeedNotification],
        root_notifications: list[tuple[str, int]],
    ) -> tuple[OpResult, list[int]]:
        current = self._get_live_node(conn, vault_id, op.node_id)
        if current is None:
            return OpResult(op.op_id, "not_found", None), []
        if op.expected_revision is not None and current.revision != op.expected_revision:
            return OpResult(op.op_id, "conflict", current), []
        if op.name is None or validate_name(op.name) is not None:
            return OpResult(op.op_id, "invalid_name", None), []
        collision = self._find_live_name(
            conn,
            vault_id,
            current.parent_id,
            op.name,
            exclude_id=current.id,
        )
        if collision is not None:
            return OpResult(op.op_id, "name_taken", node_rows.node_view(collision)), []
        if current.name == op.name:
            return OpResult(op.op_id, "ok", current), []

        now = format_utc(self._clock.now())
        root = conn.execute("SELECT kind FROM vaults WHERE id = ?", (vault_id,)).fetchone()
        renamed_root = current.mount.root_id if current.mount is not None else vault_id if root["kind"] == "file" else None
        if renamed_root is not None:
            root_notifications.extend(rename_root_nodes(conn, renamed_root, op.name, now))
            account_notifications.extend(self._account_events.append_many(
                conn, [user for user, root_id in capture_access(conn, [renamed_root]) if root_id == renamed_root],
                "root.updated", renamed_root,
            ))
            return OpResult(op.op_id, "ok", self._get_live_node(conn, vault_id, current.id)), []
        conn.execute(
            """UPDATE nodes SET name = ?, name_key = ?, revision = revision + 1,
                                updated_at = ?
               WHERE id = ?""",
            (op.name, name_key(op.name), now, current.id),
        )
        seq = self._write_feed(conn, vault_id, current.id, "node.upsert", now)
        node = self._get_live_node(conn, vault_id, current.id)
        assert node is not None
        return OpResult(op.op_id, "ok", node), [seq]

    def _move_node(
        self,
        conn: sqlite3.Connection,
        vault_id: str,
        op: TreeOp,
    ) -> tuple[OpResult, list[int]]:
        current = self._get_live_node(conn, vault_id, op.node_id)
        if current is None:
            return OpResult(op.op_id, "not_found", None), []
        if op.expected_revision is not None and current.revision != op.expected_revision:
            return OpResult(op.op_id, "conflict", current), []
        if not self._valid_parent(conn, vault_id, op.parent_id):
            return OpResult(op.op_id, "invalid_parent", None), []
        if op.parent_id == current.id or (
            current.kind == "folder"
            and self._is_descendant(conn, vault_id, op.parent_id, current.id)
        ):
            return OpResult(op.op_id, "invalid_parent", None), []
        collision = self._find_live_name(
            conn,
            vault_id,
            op.parent_id,
            current.name,
            exclude_id=current.id,
        )
        if collision is not None:
            return OpResult(op.op_id, "name_taken", node_rows.node_view(collision)), []
        if current.parent_id == op.parent_id:
            return OpResult(op.op_id, "ok", current), []

        now = format_utc(self._clock.now())
        conn.execute(
            """UPDATE nodes SET parent_id = ?, revision = revision + 1,
                                updated_at = ?
               WHERE id = ?""",
            (op.parent_id, now, current.id),
        )
        seq = self._write_feed(conn, vault_id, current.id, "node.upsert", now)
        node = self._get_live_node(conn, vault_id, current.id)
        assert node is not None
        return OpResult(op.op_id, "ok", node), [seq]

    def _delete_node(
        self,
        conn: sqlite3.Connection,
        user_id: str,
        session_id: str,
        vault_id: str,
        op: TreeOp,
        account_notifications: list[AccountFeedNotification],
    ) -> tuple[OpResult, list[int]]:
        current = self._get_live_node(conn, vault_id, op.node_id)
        if current is None:
            return OpResult(op.op_id, "not_found", None), []
        if op.expected_revision is not None and current.revision != op.expected_revision:
            return OpResult(op.op_id, "conflict", current), []
        rows = conn.execute(
            """WITH RECURSIVE subtree(id) AS (
                   SELECT id FROM nodes
                   WHERE id = ? AND vault_id = ? AND deleted_at IS NULL
                   UNION
                   SELECT n.id FROM nodes AS n
                   JOIN subtree AS s ON n.parent_id = s.id
                   WHERE n.vault_id = ? AND n.deleted_at IS NULL
               )
               SELECT n.id, n.parent_id, n.mount_root_id FROM nodes AS n
               JOIN subtree AS s ON s.id = n.id
               ORDER BY n.id""",
            (op.node_id, vault_id, vault_id),
        ).fetchall()
        nested_roots: set[str] = set()
        for row in rows:
            if row["mount_root_id"] is not None:
                nested_roots.add(row["mount_root_id"])
                nested_roots.update(policy.descendant_roots(conn, row["mount_root_id"]))
        if any(policy.vault_role(conn, user_id, nested) not in (VaultRole.OWNER, VaultRole.MANAGER) for nested in nested_roots):
            return OpResult(op.op_id, "nested_root", None), []
        before = capture_access(conn, nested_roots)
        now_value = self._clock.now()
        now = format_utc(now_value)
        purge_after = format_utc(now_value + timedelta(days=30))
        trash_batch = secrets.token_hex(16)
        for nested in nested_roots:
            conn.execute(
                """UPDATE vaults SET deleted_at = ?, deleted_by_session = ?,
                   purge_after = ?, trash_batch = ?, updated_at = ? WHERE id = ?""",
                (now, session_id, purge_after, trash_batch, now, nested),
            )
            # Until renewal a moved document can still be tagged with the
            # parent. A real delete closes those sockets by document id too.
            conn.execute(
                """INSERT INTO kick_outbox(kind, target_id, created_at, next_attempt_at)
                   SELECT 'node', id, ?, ? FROM nodes WHERE vault_id = ?
                     AND kind = 'note' AND deleted_at IS NULL AND mount_root_id IS NULL""",
                (now, now, nested),
            )
        seqs: list[int] = []
        for row in rows:
            conn.execute(
                """UPDATE nodes
                   SET revision = revision + 1, updated_at = ?, deleted_at = ?,
                       deleted_by_session = ?, trash_batch = ?, trash_root = ?,
                       original_parent_id = ?, purge_after = ?
                   WHERE id = ?""",
                (
                    now,
                    now,
                    session_id,
                    trash_batch,
                    int(row["id"] == op.node_id),
                    row["parent_id"],
                    purge_after,
                    row["id"],
                ),
            )
            seqs.append(
                self._write_feed(conn, vault_id, row["id"], "node.removed", now)
            )
        self._audit.record(
            conn,
            action="node.trashed",
            actor_user_id=user_id,
            device_session_id=session_id,
            target_type="node",
            target_id=op.node_id,
            details={
                "vault_id": vault_id,
                "trash_batch": trash_batch,
                "count": len(rows),
            },
        )
        account_notifications.extend(apply_access_change(
            conn, before, capture_access(conn, nested_roots), now, self._account_events,
        ))
        return OpResult(op.op_id, "ok", None), seqs

    def _restore_node(
        self,
        conn: sqlite3.Connection,
        user_id: str,
        session_id: str,
        vault_id: str,
        op: TreeOp,
        account_notifications: list[AccountFeedNotification],
        root_notifications: list[tuple[str, int]],
    ) -> tuple[OpResult, list[int]]:
        root = conn.execute(
            """SELECT * FROM nodes
               WHERE id = ? AND vault_id = ? AND deleted_at IS NOT NULL
                 AND trash_root = 1""",
            (op.node_id, vault_id),
        ).fetchone()
        if root is None:
            return OpResult(op.op_id, "not_found", None), []
        batch = root["trash_batch"]
        nested_roots = [row["id"] for row in conn.execute("SELECT id FROM vaults WHERE trash_batch = ?", (batch,))]
        before = capture_access(conn, nested_roots)
        rows = conn.execute(
            """SELECT id FROM nodes
               WHERE vault_id = ? AND trash_batch = ? AND deleted_at IS NOT NULL
               ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END, id""",
            (vault_id, batch, op.node_id),
        ).fetchall()

        target_parent = root["original_parent_id"]
        seqs: list[int] = []
        now = format_utc(self._clock.now())
        if not self._valid_parent(conn, vault_id, target_parent):
            target_parent, folder_seq = self._restored_folder(conn, vault_id, now)
            if folder_seq is not None:
                seqs.append(folder_seq)
        restored_name = self._available_restore_name(
            conn,
            vault_id,
            target_parent,
            root["name"],
        )

        for row in rows:
            is_root = row["id"] == op.node_id
            if is_root:
                conn.execute(
                    """UPDATE nodes
                       SET parent_id = ?, name = ?, name_key = ?,
                           revision = revision + 1, updated_at = ?,
                           deleted_at = NULL, deleted_by_session = NULL,
                           trash_batch = NULL, trash_root = 0,
                           original_parent_id = NULL, purge_after = NULL
                       WHERE id = ?""",
                    (
                        target_parent,
                        restored_name,
                        name_key(restored_name),
                        now,
                        row["id"],
                    ),
                )
            else:
                conn.execute(
                    """UPDATE nodes
                       SET revision = revision + 1, updated_at = ?,
                           deleted_at = NULL, deleted_by_session = NULL,
                           trash_batch = NULL, trash_root = 0,
                           original_parent_id = NULL, purge_after = NULL
                       WHERE id = ?""",
                    (now, row["id"]),
                )
            seqs.append(
                self._write_feed(conn, vault_id, row["id"], "node.upsert", now)
            )

        conn.execute(
            """UPDATE vaults SET deleted_at = NULL, deleted_by_session = NULL,
               purge_after = NULL, trash_batch = NULL, updated_at = ? WHERE trash_batch = ?""", (now, batch),
        )
        if root["mount_root_id"] is not None:
            root_notifications.extend(rename_root_nodes(conn, root["mount_root_id"], restored_name, now))
        account_notifications.extend(apply_access_change(
            conn, before, capture_access(conn, nested_roots), now, self._account_events,
        ))
        self._audit.record(
            conn,
            action="node.restored",
            actor_user_id=user_id,
            device_session_id=session_id,
            target_type="node",
            target_id=op.node_id,
            details={
                "vault_id": vault_id,
                "trash_batch": batch,
                "count": len(rows),
            },
        )
        node = self._get_live_node(conn, vault_id, op.node_id)
        assert node is not None
        return OpResult(op.op_id, "ok", node), seqs

    def _restored_folder(
        self,
        conn: sqlite3.Connection,
        vault_id: str,
        now: str,
    ) -> tuple[str, int | None]:
        existing = self._find_live_name(conn, vault_id, None, "Restored")
        if existing is not None and existing["kind"] == "folder" and existing["mount_root_id"] is None:
            return existing["id"], None

        folder_name = self._available_restore_name(
            conn,
            vault_id,
            None,
            "Restored",
        )
        folder_id = self._new_node_id(conn)
        conn.execute(
            """INSERT INTO nodes
               (id, vault_id, parent_id, name, name_key, kind, revision,
                created_at, updated_at)
               VALUES (?, ?, NULL, ?, ?, 'folder', 1, ?, ?)""",
            (folder_id, vault_id, folder_name, name_key(folder_name), now, now),
        )
        seq = self._write_feed(conn, vault_id, folder_id, "node.upsert", now)
        return folder_id, seq

    def _available_restore_name(
        self,
        conn: sqlite3.Connection,
        vault_id: str,
        parent_id: str | None,
        original: str,
    ) -> str:
        if validate_name(original) is not None:
            raise ValueError("stored node has an invalid name")
        if self._find_live_name(conn, vault_id, parent_id, original) is None:
            return original
        dot = original.rfind(".")
        if dot <= 0:
            stem, extension = original, ""
        else:
            stem, extension = original[:dot], original[dot:]
        number = 1
        while True:
            suffix = " (restored)" if number == 1 else f" (restored {number})"
            candidate_extension = extension
            stem_budget = 255 - len(
                (suffix + candidate_extension).encode("utf-8")
            )
            if stem_budget < 0:
                # A pathologically long last-dot suffix cannot be preserved
                # alongside the collision marker. Treat it as part of the stem
                # so the restored node remains representable.
                candidate_extension = ""
                stem_budget = 255 - len(suffix.encode("utf-8"))
                candidate_stem = self._truncate_utf8(original, stem_budget)
            else:
                candidate_stem = self._truncate_utf8(stem, stem_budget)
            candidate = f"{candidate_stem}{suffix}{candidate_extension}"
            if validate_name(candidate) is not None:
                raise ValueError("could not construct a valid restore name")
            if self._find_live_name(conn, vault_id, parent_id, candidate) is None:
                return candidate
            number += 1

    @staticmethod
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

    @staticmethod
    def _permission_for(op: TreeOp) -> Permission:
        if op.type == "restore":
            return Permission.RESTORE
        if op.type in {"create", "rename", "move", "delete"}:
            return Permission.WRITE
        raise ValueError("unsupported tree operation")

    @staticmethod
    def _validate_id(value: str, label: str) -> None:
        if not isinstance(value, str) or _ID_RE.fullmatch(value) is None:
            raise ValueError(f"{label} must be 32 lowercase hexadecimal characters")

    @classmethod
    def _validate_op(cls, op: TreeOp) -> None:
        cls._validate_id(op.op_id, "operation id")
        cls._validate_id(op.node_id, "node id")
        if op.parent_id is not None:
            cls._validate_id(op.parent_id, "parent id")
        if op.type not in {"create", "rename", "move", "delete", "restore"}:
            raise ValueError("unsupported tree operation")

    @staticmethod
    def _valid_parent(
        conn: sqlite3.Connection,
        vault_id: str,
        parent_id: str | None,
    ) -> bool:
        if parent_id is None:
            return True
        return (
            conn.execute(
                """SELECT 1 FROM nodes
                   WHERE id = ? AND vault_id = ? AND kind = 'folder'
                     AND deleted_at IS NULL AND mount_root_id IS NULL""",
                (parent_id, vault_id),
            ).fetchone()
            is not None
        )

    @staticmethod
    def _is_descendant(
        conn: sqlite3.Connection,
        vault_id: str,
        possible_descendant: str | None,
        ancestor: str,
    ) -> bool:
        node_id = possible_descendant
        visited: set[str] = set()
        while node_id is not None and node_id not in visited:
            if node_id == ancestor:
                return True
            visited.add(node_id)
            row = conn.execute(
                """SELECT parent_id FROM nodes
                   WHERE id = ? AND vault_id = ? AND deleted_at IS NULL""",
                (node_id, vault_id),
            ).fetchone()
            if row is None:
                return False
            node_id = row["parent_id"]
        return False

    @staticmethod
    def _find_live_name(
        conn: sqlite3.Connection,
        vault_id: str,
        parent_id: str | None,
        name: str,
        *,
        exclude_id: str | None = None,
    ) -> sqlite3.Row | None:
        return conn.execute(
            f"""SELECT {node_rows.NODE_COLUMNS}
               FROM nodes AS n
               {node_rows.NODE_JOINS}
               WHERE n.vault_id = ? AND n.parent_id IS ? AND n.name_key = ?
                 AND n.deleted_at IS NULL AND (? IS NULL OR n.id <> ?)""",
            (vault_id, parent_id, name_key(name), exclude_id, exclude_id),
        ).fetchone()

    @classmethod
    def _get_live_node(
        cls,
        conn: sqlite3.Connection,
        vault_id: str,
        node_id: str,
    ) -> NodeView | None:
        row = conn.execute(
            f"""SELECT {node_rows.NODE_COLUMNS}
               FROM nodes AS n
               {node_rows.NODE_JOINS}
               WHERE n.id = ? AND n.vault_id = ? AND n.deleted_at IS NULL""",
            (node_id, vault_id),
        ).fetchone()
        return None if row is None else node_rows.node_view(row)

    @staticmethod
    def _write_feed(
        conn: sqlite3.Connection,
        vault_id: str,
        node_id: str,
        kind: FeedKind,
        at: str,
    ) -> int:
        return write_event(conn, vault_id, node_id, kind, at)

    @staticmethod
    def _new_node_id(conn: sqlite3.Connection) -> str:
        while True:
            node_id = secrets.token_hex(16)
            if conn.execute("SELECT 1 FROM nodes WHERE id = ?", (node_id,)).fetchone() is None:
                return node_id

    @staticmethod
    def _encode_result(result: OpResult) -> str:
        node = None
        if result.node is not None:
            node = {
                "id": result.node.id,
                "parent_id": result.node.parent_id,
                "name": result.node.name,
                "kind": result.node.kind,
                "revision": result.node.revision,
                "text_sha256": result.node.text_sha256,
                "content": (
                    None
                    if result.node.content is None
                    else {
                        "version_id": result.node.content.version_id,
                        "sha256": result.node.content.sha256,
                        "size": result.node.content.size,
                        "seq": result.node.content.seq,
                        "thumbnail": result.node.content.thumbnail,
                    }
                ),
                "incoming": (
                    None
                    if result.node.incoming is None
                    else {
                        "sha256": result.node.incoming.sha256,
                        "size": result.node.incoming.size,
                        "received": result.node.incoming.received,
                        "device_name": result.node.incoming.device_name,
                        "thumbnail": result.node.incoming.thumbnail,
                    }
                ),
                "mount": (
                    None
                    if result.node.mount is None
                    else {
                        "root_id": result.node.mount.root_id,
                        "kind": result.node.mount.kind,
                    }
                ),
            }
        return json.dumps(
            {"op_id": result.op_id, "status": result.status, "node": node, "root_id": result.root_id},
            sort_keys=True,
            separators=(",", ":"),
        )

    @staticmethod
    def _decode_result(encoded: str) -> OpResult:
        value = json.loads(encoded)
        raw_node = value["node"]
        node = None
        if raw_node is not None:
            raw_content = raw_node.get("content")
            content = (
                None
                if raw_content is None
                else FileContent(
                    version_id=raw_content["version_id"],
                    sha256=raw_content["sha256"],
                    size=raw_content["size"],
                    seq=raw_content["seq"],
                    thumbnail=raw_content.get("thumbnail", False),
                )
            )
            raw_incoming = raw_node.get("incoming")
            incoming = (
                None
                if raw_incoming is None
                else IncomingContent(
                    sha256=raw_incoming["sha256"],
                    size=raw_incoming["size"],
                    received=raw_incoming["received"],
                    device_name=raw_incoming["device_name"],
                    thumbnail=raw_incoming["thumbnail"],
                )
            )
            raw_mount = raw_node.get("mount")
            mount = (
                None
                if raw_mount is None
                else MountView(
                    root_id=raw_mount["root_id"],
                    kind=raw_mount["kind"],
                )
            )
            node = NodeView(
                id=raw_node["id"],
                parent_id=raw_node["parent_id"],
                name=raw_node["name"],
                kind=cast(NodeKind, raw_node["kind"]),
                revision=raw_node["revision"],
                text_sha256=raw_node["text_sha256"],
                content=content,
                incoming=incoming,
                mount=mount,
            )
        return OpResult(
            op_id=value["op_id"],
            status=cast(OpStatus, value["status"]),
            node=node,
            root_id=value.get("root_id"),
        )
