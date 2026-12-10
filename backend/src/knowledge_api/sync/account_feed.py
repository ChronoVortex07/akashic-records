"""Durable per-user root and placement feed."""

from __future__ import annotations

import sqlite3
from dataclasses import dataclass
from typing import Iterable, Literal, Protocol, TypeAlias, cast

from knowledge_api.clock import Clock, format_utc
from knowledge_api.db import Database

from .models import Root, RootKind, RootParent
from .policy import VaultRole, vault_role

AccountFeedKind: TypeAlias = Literal[
    "root.added",
    "root.updated",
    "root.removed",
    "placement.changed",
]
AccountFeedNotification: TypeAlias = tuple[str, int]


class AccountFeedPublisher(Protocol):
    def publish_account(self, user_id: str, seq: int) -> None: ...


@dataclass(frozen=True)
class AccountFeedEvent:
    seq: int
    kind: AccountFeedKind
    root_id: str
    root: Root | None
    placement: str | None


@dataclass(frozen=True)
class AccountFeedPage:
    events: list[AccountFeedEvent]
    cursor: int
    reset: bool


class AccountFeed:
    def __init__(self, database: Database, clock: Clock) -> None:
        self._db = database
        self._clock = clock

    def append(
        self,
        conn: sqlite3.Connection,
        user_id: str,
        kind: AccountFeedKind,
        root_id: str,
    ) -> int:
        row = conn.execute(
            """INSERT INTO account_feed_state(user_id, sequence, prune_watermark)
               VALUES (?, 1, 0)
               ON CONFLICT(user_id) DO UPDATE SET sequence = sequence + 1
               RETURNING sequence""",
            (user_id,),
        ).fetchone()
        if row is None:  # pragma: no cover - SQLite RETURNING is exhaustive
            raise RuntimeError("account feed state update returned no sequence")
        sequence = int(row[0])
        conn.execute(
            """INSERT INTO account_feed_events(user_id, seq, kind, root_id, at)
               VALUES (?, ?, ?, ?, ?)""",
            (user_id, sequence, kind, root_id, format_utc(self._clock.now())),
        )
        return sequence

    def page(
        self,
        user_id: str,
        after: int,
        limit: int = 500,
        client_revision: int = 7,
    ) -> AccountFeedPage:
        if after < 0:
            raise ValueError("account feed cursor cannot be negative")
        if not 1 <= limit <= 500:
            raise ValueError("account feed limit must be between 1 and 500")

        with self._db.connect() as conn:
            conn.execute("BEGIN")
            state = conn.execute(
                """SELECT sequence, prune_watermark
                   FROM account_feed_state WHERE user_id = ?""",
                (user_id,),
            ).fetchone()
            sequence = 0 if state is None else int(state["sequence"])
            prune_watermark = 0 if state is None else int(state["prune_watermark"])
            scanned = conn.execute(
                """SELECT e.seq, e.kind, e.root_id, v.parent_root_id
                   FROM account_feed_events AS e
                   LEFT JOIN vaults AS v ON v.id = e.root_id
                   WHERE e.user_id = ? AND e.seq > ?
                   ORDER BY e.seq
                   LIMIT ?""",
                (user_id, after, limit),
            ).fetchall()
            rows = [
                row
                for row in scanned
                if client_revision >= 7 or row["parent_root_id"] is None
            ]
            events = [self._event(conn, user_id, row) for row in rows]

        reset = after < prune_watermark
        if scanned:
            cursor = int(scanned[-1]["seq"])
        elif reset:
            cursor = sequence
        else:
            cursor = after
        return AccountFeedPage(events, cursor, reset)

    @staticmethod
    def _event(
        conn: sqlite3.Connection,
        user_id: str,
        row: sqlite3.Row,
    ) -> AccountFeedEvent:
        kind = cast(AccountFeedKind, row["kind"])
        root_id = row["root_id"]
        root = None
        if kind in ("root.added", "root.updated"):
            role = vault_role(conn, user_id, root_id)
            if role is not None:
                root_row = conn.execute(
                    """SELECT v.id, v.name, v.kind,
                              v.parent_root_id, v.mount_node_id,
                              u.display_name AS owner_name,
                              c.lead_root_id
                       FROM vaults AS v
                       JOIN users AS u ON u.id = v.owner_id
                       LEFT JOIN companions AS c ON c.root_id = v.id
                       WHERE v.id = ?""",
                    (root_id,),
                ).fetchone()
                if root_row is not None:
                    parent = None
                    if (
                        root_row["parent_root_id"] is not None
                        and root_row["mount_node_id"] is not None
                        and vault_role(
                            conn, user_id, root_row["parent_root_id"]
                        ) is not None
                    ):
                        parent = RootParent(
                            root_row["parent_root_id"],
                            root_row["mount_node_id"],
                        )
                    lead_root_id = root_row["lead_root_id"]
                    if (
                        lead_root_id is not None
                        and vault_role(conn, user_id, lead_root_id) is None
                    ):
                        lead_root_id = None
                    root = Root(
                        id=root_row["id"],
                        name=root_row["name"],
                        kind=cast(RootKind, root_row["kind"]),
                        role=cast(VaultRole, role),
                        owner_name=root_row["owner_name"],
                        parent=parent,
                        lead_root_id=lead_root_id,
                    )

        placement = None
        if kind == "placement.changed":
            placement_row = conn.execute(
                "SELECT path FROM placements WHERE user_id = ? AND root_id = ?",
                (user_id, root_id),
            ).fetchone()
            if placement_row is not None:
                placement = placement_row["path"]

        return AccountFeedEvent(
            seq=int(row["seq"]),
            kind=kind,
            root_id=root_id,
            root=root,
            placement=placement,
        )


class AccountFeedCoordinator:
    """Pair durable account events with their post-commit wakeups."""

    def __init__(
        self,
        feed: AccountFeed | None = None,
        notifier: AccountFeedPublisher | None = None,
    ) -> None:
        if (feed is None) != (notifier is None):
            raise ValueError("account feed and notifier must be configured together")
        self._feed = feed
        self._notifier = notifier

    @staticmethod
    def visible_users(conn: sqlite3.Connection, root_id: str) -> list[str]:
        return [
            row["user_id"]
            for row in conn.execute(
                """SELECT user_id FROM (
                       SELECT v.owner_id AS user_id, 0 AS sort_order
                       FROM vaults AS v
                       JOIN users AS u ON u.id = v.owner_id
                       WHERE v.id = ? AND v.deleted_at IS NULL
                         AND u.status = 'active'
                       UNION ALL
                       SELECT s.user_id, 1 AS sort_order
                       FROM vault_shares AS s
                       JOIN users AS u ON u.id = s.user_id
                       JOIN vaults AS v ON v.id = s.vault_id
                       WHERE s.vault_id = ? AND s.status = 'active'
                         AND v.deleted_at IS NULL AND u.status = 'active'
                         AND s.user_id <> v.owner_id
                   )
                   WHERE user_id IS NOT NULL
                   ORDER BY sort_order, user_id""",
                (root_id, root_id),
            )
        ]

    def append(
        self,
        conn: sqlite3.Connection,
        user_id: str,
        kind: AccountFeedKind,
        root_id: str,
    ) -> AccountFeedNotification | None:
        if self._feed is None:
            return None
        return user_id, self._feed.append(conn, user_id, kind, root_id)

    def append_many(
        self,
        conn: sqlite3.Connection,
        user_ids: Iterable[str],
        kind: AccountFeedKind,
        root_id: str,
    ) -> list[AccountFeedNotification]:
        if self._feed is None:
            return []
        return [
            (user_id, self._feed.append(conn, user_id, kind, root_id))
            for user_id in user_ids
        ]

    def append_visible(
        self,
        conn: sqlite3.Connection,
        kind: AccountFeedKind,
        root_id: str,
    ) -> list[AccountFeedNotification]:
        return self.append_many(
            conn,
            self.visible_users(conn, root_id),
            kind,
            root_id,
        )

    def publish(self, notification: AccountFeedNotification | None) -> None:
        if notification is None:
            return
        if self._notifier is None:  # pragma: no cover - guarded by paired setup
            raise RuntimeError("account feed coordinator is disabled")
        self._notifier.publish_account(*notification)

    def publish_many(self, notifications: Iterable[AccountFeedNotification]) -> None:
        for notification in notifications:
            self.publish(notification)
