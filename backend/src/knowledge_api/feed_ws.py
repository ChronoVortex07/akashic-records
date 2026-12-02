"""Authenticated change-feed WebSockets and in-process revocation kicks."""

from __future__ import annotations

import asyncio
import threading
from dataclasses import dataclass, field

from fastapi import APIRouter, Depends, WebSocket
from starlette.concurrency import run_in_threadpool
from starlette.websockets import WebSocketDisconnect

from .accounts.models import UserStatus
from .guards import FEED_SUBPROTOCOL, device_session_ws

HEARTBEAT_SECONDS = 25.0
_UNAUTHORIZED_CLOSE = 4401


@dataclass(eq=False)
class _FeedConnection:
    websocket: WebSocket
    session_id: str
    user_id: str
    loop: asyncio.AbstractEventLoop
    closed: asyncio.Event = field(default_factory=asyncio.Event)
    close_sent: threading.Event = field(default_factory=threading.Event)


class FeedSockets:
    """Track local feed sockets and synchronously deliver revocation kicks."""

    def __init__(self) -> None:
        self._connections: set[_FeedConnection] = set()
        self._lock = threading.Lock()

    async def register(self, websocket: WebSocket) -> _FeedConnection:
        connection = _FeedConnection(
            websocket=websocket,
            session_id=websocket.state.device_session.id,
            user_id=websocket.state.user.id,
            loop=asyncio.get_running_loop(),
        )
        with self._lock:
            self._connections.add(connection)
        return connection

    async def unregister(self, connection: _FeedConnection) -> None:
        with self._lock:
            self._connections.discard(connection)

    def close_matching(self, kind: str, target_id: str) -> None:
        """Close session/user matches; content-node kicks do not affect feeds."""

        if kind not in {"session", "user"}:
            return
        with self._lock:
            connections = [
                connection
                for connection in self._connections
                if not connection.closed.is_set()
                and (
                    (kind == "session" and connection.session_id == target_id)
                    or (kind == "user" and connection.user_id == target_id)
                )
            ]
        try:
            running = asyncio.get_running_loop()
        except RuntimeError:
            running = None
        for connection in connections:
            if connection.loop.is_closed():
                continue
            if running is connection.loop:
                connection.closed.set()
            else:
                connection.loop.call_soon_threadsafe(connection.closed.set)
        if running is not None:
            return
        for connection in connections:
            if not connection.close_sent.wait(timeout=3):
                raise TimeoutError("feed socket close did not complete")


async def _discard_client_messages(websocket: WebSocket) -> None:
    """Consume and ignore client messages while noticing disconnects promptly."""

    try:
        while True:
            message = await websocket.receive()
            if message["type"] == "websocket.disconnect":
                return
    except (RuntimeError, WebSocketDisconnect):
        return


def _session_is_live(websocket: WebSocket) -> bool:
    user = websocket.app.state.account_service.get_user(websocket.state.user.id)
    if user is None or user.status is not UserStatus.ACTIVE:
        return False
    return any(
        session.id == websocket.state.device_session.id
        for session in websocket.app.state.session_service.list_devices(user.id)
    )


def _current_seq(websocket: WebSocket, vault_id: str) -> int:
    with websocket.app.state.database.connect() as connection:
        row = connection.execute(
            "SELECT COALESCE(max(seq), 0) FROM feed_events WHERE vault_id = ?",
            (vault_id,),
        ).fetchone()
    return int(row[0])


async def _cancel(*tasks: asyncio.Task[object]) -> None:
    for task in tasks:
        if not task.done():
            task.cancel()
    if tasks:
        await asyncio.gather(*tasks, return_exceptions=True)


def build_feed_ws_router() -> APIRouter:
    router = APIRouter(prefix="/v2")

    @router.websocket(
        "/vaults/{vault_id}/feed/ws",
        dependencies=[Depends(device_session_ws)],
    )
    async def feed_socket(websocket: WebSocket, vault_id: str) -> None:
        notifier = websocket.app.state.feed_notifier
        sockets: FeedSockets = websocket.app.state.feed_sockets
        await websocket.accept(subprotocol=FEED_SUBPROTOCOL)
        connection = await sockets.register(websocket)
        receiver = asyncio.create_task(_discard_client_messages(websocket))
        closed = asyncio.create_task(connection.closed.wait())
        feed_wait: asyncio.Task[int] | None = None
        try:
            last_sent = await run_in_threadpool(
                _current_seq,
                websocket,
                vault_id,
            )
            await websocket.send_json({"type": "seq", "seq": last_sent})
            loop = asyncio.get_running_loop()
            next_ping = loop.time() + HEARTBEAT_SECONDS

            while True:
                timeout = max(0.0, next_ping - loop.time())
                feed_wait = asyncio.create_task(
                    notifier.wait(vault_id, last_sent, timeout)
                )
                done, _ = await asyncio.wait(
                    {feed_wait, receiver, closed},
                    return_when=asyncio.FIRST_COMPLETED,
                )
                if receiver in done:
                    await _cancel(feed_wait)
                    return
                if closed in done:
                    await _cancel(feed_wait)
                    try:
                        await websocket.close(code=_UNAUTHORIZED_CLOSE)
                    finally:
                        connection.close_sent.set()
                    return

                latest = feed_wait.result()
                if not await run_in_threadpool(_session_is_live, websocket):
                    connection.closed.set()
                    try:
                        await websocket.close(code=_UNAUTHORIZED_CLOSE)
                    finally:
                        connection.close_sent.set()
                    return
                if latest > last_sent:
                    await websocket.send_json({"type": "seq", "seq": latest})
                    last_sent = latest
                if loop.time() >= next_ping:
                    await websocket.send_json({"type": "ping"})
                    next_ping = loop.time() + HEARTBEAT_SECONDS
        except (RuntimeError, WebSocketDisconnect):
            return
        finally:
            connection.closed.set()
            connection.close_sent.set()
            await _cancel(
                receiver,
                closed,
                *(() if feed_wait is None else (feed_wait,)),
            )
            await sockets.unregister(connection)

    return router
