"""Reliable delivery of revocation kicks to live socket holders."""

from __future__ import annotations

import logging
import time
from datetime import timedelta
from typing import Any, Protocol

import anyio

from knowledge_api.clock import Clock, format_utc
from knowledge_api.db import Database

from .sync_client import SyncClient

_log = logging.getLogger("knowledge_api")
_DELIVERY_DEADLINE_SECONDS = 3.0


class LocalKickTarget(Protocol):
    def close_matching(self, kind: str, target_id: str) -> None: ...


def drain_kicks(
    db: Database,
    client: SyncClient,
    clock: Clock,
    local: LocalKickTarget | None = None,
    *,
    after_id: int | None = None,
    deadline: float | None = None,
) -> int:
    """Deliver due rows, without retaining a database transaction during I/O."""

    completed = 0
    while True:
        if deadline is not None and time.monotonic() >= deadline:
            return completed
        now_value = clock.now()
        now = format_utc(now_value)
        stale_before = format_utc(now_value - timedelta(seconds=360))
        with db.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            rows = conn.execute(
                """SELECT * FROM kick_outbox
                   WHERE done_at IS NULL
                     AND (? IS NULL OR id > ?)
                     AND (
                         julianday(created_at) < julianday(?)
                         OR julianday(next_attempt_at) <= julianday(?)
                     )
                   ORDER BY julianday(created_at), id
                   LIMIT 100""",
                (after_id, after_id, stale_before, now),
            ).fetchall()
        if not rows:
            return completed

        for row in rows:
            if deadline is not None and time.monotonic() >= deadline:
                return completed

            if row["created_at"] < stale_before:
                with db.connect() as conn:
                    cursor = conn.execute(
                        """UPDATE kick_outbox SET done_at = ?
                           WHERE id = ? AND done_at IS NULL""",
                        (now, row["id"]),
                    )
                completed += cursor.rowcount
                continue

            failed = False
            if local is not None:
                try:
                    local.close_matching(row["kind"], row["target_id"])
                except Exception:
                    failed = True
            timeout = None
            if deadline is not None:
                timeout = deadline - time.monotonic()
                if timeout <= 0:
                    return completed
            try:
                if timeout is None:
                    client.kick(row["kind"], row["target_id"])
                else:
                    client.kick(
                        row["kind"],
                        row["target_id"],
                        timeout=timeout,
                    )
            except Exception:
                failed = True

            if not failed:
                with db.connect() as conn:
                    cursor = conn.execute(
                        """UPDATE kick_outbox SET done_at = ?
                           WHERE id = ? AND done_at IS NULL""",
                        (now, row["id"]),
                    )
                completed += cursor.rowcount
                continue

            attempts = int(row["attempts"]) + 1
            delay = min(2**attempts, 30)
            with db.connect() as conn:
                conn.execute(
                    """UPDATE kick_outbox
                       SET attempts = ?, next_attempt_at = ?
                       WHERE id = ? AND done_at IS NULL""",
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

        high_water_id = await anyio.to_thread.run_sync(self._high_water_id)
        drained = False

        async def send_wrapper(message: dict[str, Any]) -> None:
            nonlocal drained
            if message["type"] == "http.response.start" and not drained:
                drained = True
                delivered = 0
                deadline = time.monotonic() + _DELIVERY_DEADLINE_SECONDS
                try:
                    with anyio.move_on_after(_DELIVERY_DEADLINE_SECONDS):
                        delivered = await anyio.to_thread.run_sync(
                            self._drain,
                            high_water_id,
                            deadline,
                            abandon_on_cancel=True,
                        )
                except Exception:
                    pass
                pending = await anyio.to_thread.run_sync(
                    self._pending_count,
                    high_water_id,
                )
                if pending:
                    _log.warning(
                        "kick delivery pending (delivered=%d pending=%d)",
                        delivered,
                        pending,
                    )
            await send(message)

        await self.app(scope, receive, send_wrapper)

    def _high_water_id(self) -> int:
        with self._db.connect() as conn:
            row = conn.execute(
                "SELECT COALESCE(MAX(id), 0) AS id FROM kick_outbox"
            ).fetchone()
        return int(row["id"])

    def _pending_count(self, after_id: int) -> int:
        with self._db.connect() as conn:
            row = conn.execute(
                """SELECT COUNT(*) AS count FROM kick_outbox
                   WHERE id > ? AND done_at IS NULL""",
                (after_id,),
            ).fetchone()
        return int(row["count"])

    def _drain(self, after_id: int, deadline: float) -> int:
        return drain_kicks(
            self._db,
            self._client,
            self._clock,
            self._local,
            after_id=after_id,
            deadline=deadline,
        )
