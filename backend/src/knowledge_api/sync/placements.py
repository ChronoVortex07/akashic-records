"""Private, per-user root placement metadata."""

from __future__ import annotations

from dataclasses import dataclass

from knowledge_api.clock import Clock, format_utc
from knowledge_api.db import Database

from .account_feed import AccountFeed
from .feed_notify import FeedNotifier
from .names import validate_name
from .policy import NotVisible, vault_role


@dataclass(frozen=True)
class Placement:
    root_id: str
    path: str


class PlacementService:
    def __init__(
        self,
        database: Database,
        clock: Clock,
        notifier: FeedNotifier,
        account_feed: AccountFeed,
    ) -> None:
        self._db = database
        self._clock = clock
        self._notifier = notifier
        self._account_feed = account_feed

    def list(self, user_id: str) -> list[Placement]:
        with self._db.connect() as conn:
            rows = conn.execute(
                """SELECT root_id, path FROM placements
                   WHERE user_id = ?
                   ORDER BY path COLLATE NOCASE, root_id""",
                (user_id,),
            ).fetchall()
        return [Placement(row["root_id"], row["path"]) for row in rows]

    def put(self, user_id: str, root_id: str, path: str) -> None:
        self._validate_path(path)
        notification: tuple[str, int] | None = None
        with self._db.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            if vault_role(conn, user_id, root_id) is None:
                raise NotVisible()
            existing = conn.execute(
                "SELECT path FROM placements WHERE user_id = ? AND root_id = ?",
                (user_id, root_id),
            ).fetchone()
            if existing is None or existing["path"] != path:
                conn.execute(
                    """INSERT INTO placements(user_id, root_id, path, updated_at)
                       VALUES (?, ?, ?, ?)
                       ON CONFLICT(user_id, root_id) DO UPDATE SET
                           path = excluded.path,
                           updated_at = excluded.updated_at""",
                    (user_id, root_id, path, format_utc(self._clock.now())),
                )
                notification = (
                    user_id,
                    self._account_feed.append(
                        conn, user_id, "placement.changed", root_id
                    ),
                )
        if notification is not None:
            self._notifier.publish_account(*notification)

    def delete(self, user_id: str, root_id: str) -> None:
        notification: tuple[str, int] | None = None
        with self._db.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            changed = conn.execute(
                "DELETE FROM placements WHERE user_id = ? AND root_id = ?",
                (user_id, root_id),
            ).rowcount
            if changed:
                notification = (
                    user_id,
                    self._account_feed.append(
                        conn, user_id, "placement.changed", root_id
                    ),
                )
        if notification is not None:
            self._notifier.publish_account(*notification)

    @staticmethod
    def _validate_path(path: str) -> None:
        if path == "":
            return
        if any(validate_name(segment) is not None for segment in path.split("/")):
            raise ValueError("invalid placement path")
