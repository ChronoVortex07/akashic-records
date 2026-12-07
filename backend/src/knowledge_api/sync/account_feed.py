"""Durable per-user root and placement feed."""

from __future__ import annotations

import sqlite3
from dataclasses import dataclass
from typing import Literal, TypeAlias, cast

from knowledge_api.clock import Clock, format_utc
from knowledge_api.db import Database

from .models import Root, RootKind
from .policy import VaultRole, vault_role

AccountFeedKind: TypeAlias = Literal[
    "root.added",
    "root.updated",
    "root.removed",
    "placement.changed",
]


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

    def page(self, user_id: str, after: int, limit: int = 500) -> AccountFeedPage:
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
            rows = conn.execute(
                """SELECT seq, kind, root_id FROM account_feed_events
                   WHERE user_id = ? AND seq > ?
                   ORDER BY seq
                   LIMIT ?""",
                (user_id, after, limit),
            ).fetchall()
            events = [self._event(conn, user_id, row) for row in rows]

        reset = after < prune_watermark
        if events:
            cursor = events[-1].seq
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
                    """SELECT v.id, v.name, v.kind, u.display_name AS owner_name
                       FROM vaults AS v
                       JOIN users AS u ON u.id = v.owner_id
                       WHERE v.id = ?""",
                    (root_id,),
                ).fetchone()
                if root_row is not None:
                    root = Root(
                        id=root_row["id"],
                        name=root_row["name"],
                        kind=cast(RootKind, root_row["kind"]),
                        role=cast(VaultRole, role),
                        owner_name=root_row["owner_name"],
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
