"""Reliable delivery of revocation kicks to live socket holders."""

from __future__ import annotations

from datetime import timedelta
from typing import Any, Protocol

import anyio

from knowledge_api.clock import Clock, format_utc
from knowledge_api.db import Database

from .sync_client import SyncClient


class LocalKickTarget(Protocol):
    def close_matching(self, kind: str, target_id: str) -> None: ...


def drain_kicks(
    db: Database,
    client: SyncClient,
    clock: Clock,
    local: LocalKickTarget | None = None,
) -> int:
    """Deliver every due row in order, serializing drainers with a DB lock."""

    completed = 0
    while True:
        now_value = clock.now()
        now = format_utc(now_value)
        stale_before = format_utc(now_value - timedelta(seconds=360))
        with db.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute(
                """SELECT * FROM kick_outbox
                   WHERE done_at IS NULL
                     AND (
                         julianday(created_at) < julianday(?)
                         OR julianday(next_attempt_at) <= julianday(?)
                     )
                   ORDER BY julianday(created_at), id
                   LIMIT 1""",
                (stale_before, now),
            ).fetchone()
            if row is None:
                return completed

            if row["created_at"] < stale_before:
                conn.execute(
                    "UPDATE kick_outbox SET done_at = ? WHERE id = ?",
                    (now, row["id"]),
                )
                completed += 1
                continue

            failed = False
            if local is not None:
                try:
                    local.close_matching(row["kind"], row["target_id"])
                except Exception:
                    failed = True
            try:
                client.kick(row["kind"], row["target_id"])
            except Exception:
                failed = True

            if not failed:
                conn.execute(
                    "UPDATE kick_outbox SET done_at = ? WHERE id = ?",
                    (now, row["id"]),
                )
                completed += 1
                continue

            attempts = int(row["attempts"]) + 1
            delay = min(2**attempts, 30)
            conn.execute(
                """UPDATE kick_outbox
                   SET attempts = ?, next_attempt_at = ?
                   WHERE id = ?""",
                (
                    attempts,
                    format_utc(now_value + timedelta(seconds=delay)),
                    row["id"],
                ),
            )


class KickDrainMiddleware:
    """Delay mutation responses until due revocation kicks have been attempted."""

    def __init__(
        self,
        app: Any,
        db: Database,
        client: SyncClient,
        clock: Clock,
        local: LocalKickTarget | None = None,
    ) -> None:
        self.app = app
        self._db = db
        self._client = client
        self._clock = clock
        self._local = local

    async def __call__(self, scope: dict[str, Any], receive: Any, send: Any) -> None:
        if scope["type"] != "http" or scope.get("method") == "GET":
            await self.app(scope, receive, send)
            return

        drained = False

        async def send_wrapper(message: dict[str, Any]) -> None:
            nonlocal drained
            if message["type"] == "http.response.start" and not drained:
                drained = True
                with anyio.move_on_after(3):
                    await anyio.to_thread.run_sync(
                        self._drain,
                        abandon_on_cancel=True,
                    )
            await send(message)

        await self.app(scope, receive, send_wrapper)

    def _drain(self) -> int:
        return drain_kicks(
            self._db,
            self._client,
            self._clock,
            self._local,
        )
