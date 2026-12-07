"""Authenticated change-feed WebSockets and in-process revocation kicks."""

from __future__ import annotations

import asyncio
import logging
import threading
from dataclasses import dataclass, field

from fastapi import APIRouter, Depends, WebSocket
from starlette.concurrency import run_in_threadpool
from starlette.websockets import (
    WebSocketDisconnect,
    WebSocketDisconnected,
    WebSocketState,
)

from .accounts.models import UserStatus
from .accounts.sessions import SessionError
from .guards import FEED_SUBPROTOCOL, device_session_ws
from .sync.feed_store import current_sequence
from .sync.policy import NotVisible, Permission, require

HEARTBEAT_SECONDS = 25.0
PER_SESSION_SOCKET_LIMIT = 4
GLOBAL_SOCKET_LIMIT = 1024
_UNAUTHORIZED_CLOSE = 4401
_EVICTED_CLOSE = 4409
_TRY_AGAIN_CLOSE = 1013
_INTERNAL_ERROR_CLOSE = 1011

_log = logging.getLogger("knowledge_api.feed_ws")


class _FeedCapacityExceeded(Exception):
    """The process-wide feed-socket capacity has been reached."""


@dataclass(eq=False)
class _FeedConnection:
    websocket: WebSocket
    session_id: str
    user_id: str
    vault_id: str | None
    loop: asyncio.AbstractEventLoop
    order: int
    closed: asyncio.Event = field(default_factory=asyncio.Event)
    close_sent: threading.Event = field(default_factory=threading.Event)
    close_code: int | None = None
    admitted: bool = True
    changed: asyncio.Event = field(default_factory=asyncio.Event)
    subscriptions: set[str] = field(default_factory=set)
    pending_subscriptions: set[str] = field(default_factory=set)
    revoked_subscriptions: list[str] = field(default_factory=list)


class FeedSockets:
    """Track local feed sockets, admission capacity, and revocation kicks."""

    def __init__(
        self,
        *,
        per_session_limit: int = PER_SESSION_SOCKET_LIMIT,
        global_limit: int = GLOBAL_SOCKET_LIMIT,
    ) -> None:
        if per_session_limit < 1 or global_limit < 1:
            raise ValueError("feed socket limits must be positive")
        self._per_session_limit = per_session_limit
        self._global_limit = global_limit
        self._connections: set[_FeedConnection] = set()
        self._admitted_count = 0
        self._next_order = 0
        self._lock = threading.Lock()

    async def register(
        self,
        websocket: WebSocket,
        vault_id: str | None,
    ) -> _FeedConnection:
        evicted: _FeedConnection | None = None
        with self._lock:
            session_connections = [
                connection
                for connection in self._connections
                if connection.admitted
                and connection.session_id == websocket.state.device_session.id
            ]
            if len(session_connections) >= self._per_session_limit:
                evicted = min(
                    session_connections,
                    key=lambda connection: connection.order,
                )

            projected_count = self._admitted_count - int(evicted is not None)
            if projected_count >= self._global_limit:
                raise _FeedCapacityExceeded

            if evicted is not None:
                evicted.admitted = False
                evicted.close_code = evicted.close_code or _EVICTED_CLOSE
                self._admitted_count -= 1

            self._next_order += 1
            connection = _FeedConnection(
                websocket=websocket,
                session_id=websocket.state.device_session.id,
                user_id=websocket.state.user.id,
                vault_id=vault_id,
                loop=asyncio.get_running_loop(),
                order=self._next_order,
            )
            self._connections.add(connection)
            self._admitted_count += 1

        if evicted is not None:
            self._wake(evicted)
        return connection

    async def unregister(self, connection: _FeedConnection) -> None:
        with self._lock:
            if connection not in self._connections:
                return
            self._connections.remove(connection)
            if connection.admitted:
                connection.admitted = False
                self._admitted_count -= 1

    @property
    def admitted(self) -> int:
        with self._lock:
            return self._admitted_count

    def requested_close_code(self, connection: _FeedConnection) -> int | None:
        with self._lock:
            return connection.close_code

    def begin_subscription(
        self,
        connection: _FeedConnection,
        root_id: str,
        *,
        limit: int = 512,
    ) -> bool:
        """Register a pending mux subscription before its final policy check."""

        with self._lock:
            if connection not in self._connections or not connection.admitted:
                return False
            if root_id in connection.subscriptions:
                return True
            if root_id in connection.pending_subscriptions:
                return True
            if (
                len(connection.subscriptions)
                + len(connection.pending_subscriptions)
                >= limit
            ):
                return False
            connection.pending_subscriptions.add(root_id)
            return True

    def finish_subscription(
        self,
        connection: _FeedConnection,
        root_id: str,
    ) -> bool:
        """Promote a still-pending subscription after the second policy check."""

        with self._lock:
            if connection not in self._connections or not connection.admitted:
                return False
            if root_id in connection.subscriptions:
                return True
            if root_id not in connection.pending_subscriptions:
                return False
            connection.pending_subscriptions.remove(root_id)
            connection.subscriptions.add(root_id)
            return True

    def unsubscribe(self, connection: _FeedConnection, root_id: str) -> None:
        with self._lock:
            connection.pending_subscriptions.discard(root_id)
            connection.subscriptions.discard(root_id)
            connection.revoked_subscriptions = [
                revoked
                for revoked in connection.revoked_subscriptions
                if revoked != root_id
            ]

    def is_subscribed(self, connection: _FeedConnection, root_id: str) -> bool:
        with self._lock:
            return root_id in connection.subscriptions

    def subscriptions(self, connection: _FeedConnection) -> tuple[str, ...]:
        with self._lock:
            return tuple(sorted(connection.subscriptions))

    def take_revocations(self, connection: _FeedConnection) -> list[str]:
        with self._lock:
            revoked = connection.revoked_subscriptions
            connection.revoked_subscriptions = []
            return revoked

    @staticmethod
    def _wake(connection: _FeedConnection) -> None:
        if connection.loop.is_closed():
            connection.close_sent.set()
            return
        try:
            running = asyncio.get_running_loop()
        except RuntimeError:
            running = None
        if running is connection.loop:
            connection.closed.set()
            return
        try:
            connection.loop.call_soon_threadsafe(connection.closed.set)
        except RuntimeError:
            connection.close_sent.set()

    @staticmethod
    def _wake_changed(connection: _FeedConnection) -> None:
        if connection.loop.is_closed():
            return
        try:
            running = asyncio.get_running_loop()
        except RuntimeError:
            running = None
        if running is connection.loop:
            connection.changed.set()
            return
        try:
            connection.loop.call_soon_threadsafe(connection.changed.set)
        except RuntimeError:
            return

    def close_matching(self, kind: str, target_id: str) -> None:
        """Close session, user or user/root matches; node kicks do not affect feeds."""

        if kind == "user_vault":
            kind = "user_root"
        if kind not in {"session", "user", "user_root"}:
            return
        connections: list[_FeedConnection] = []
        changed: list[_FeedConnection] = []
        with self._lock:
            for connection in self._connections:
                if connection.close_sent.is_set():
                    continue
                close = (
                    (kind == "session" and connection.session_id == target_id)
                    or (kind == "user" and connection.user_id == target_id)
                    or (
                        kind == "user_root"
                        and connection.vault_id is not None
                        and f"{connection.user_id}:{connection.vault_id}"
                        == target_id
                    )
                )
                if close:
                    connection.close_code = _UNAUTHORIZED_CLOSE
                    connections.append(connection)
                    continue
                if kind != "user_root" or connection.vault_id is not None:
                    continue
                user_id, separator, root_id = target_id.partition(":")
                if not separator or connection.user_id != user_id:
                    continue
                if root_id in connection.pending_subscriptions:
                    connection.pending_subscriptions.remove(root_id)
                if root_id in connection.subscriptions:
                    connection.subscriptions.remove(root_id)
                    connection.revoked_subscriptions.append(root_id)
                    changed.append(connection)

        for connection in connections:
            self._wake(connection)
        for connection in changed:
            self._wake_changed(connection)

        try:
            asyncio.get_running_loop()
        except RuntimeError:
            for connection in connections:
                if not connection.close_sent.wait(timeout=3):
                    raise TimeoutError("feed socket close did not complete")


async def _discard_client_messages(websocket: WebSocket) -> None:
    """Consume and ignore client messages while noticing disconnects promptly."""

    while True:
        message = await websocket.receive()
        if message["type"] == "websocket.disconnect":
            return


def _session_authentication_is_live(websocket: WebSocket) -> bool:
    try:
        authentication = (
            websocket.app.state.session_service.authenticate_access_token_with_expiry(
                websocket.state.feed_access_token
            )
        )
    except SessionError:
        return False
    session = authentication.session
    if session.id != websocket.state.device_session.id:
        return False
    user = websocket.app.state.account_service.get_user(session.user_id)
    if user is None or user.status is not UserStatus.ACTIVE:
        return False
    if user.id != websocket.state.user.id:
        return False
    websocket.state.access_token_expires_at = authentication.expires_at
    websocket.state.device_session = session
    websocket.state.user = user
    return True


def _authentication_is_live(websocket: WebSocket, vault_id: str) -> bool:
    if not _session_authentication_is_live(websocket):
        return False
    # A share can be removed after the route guard but before registration,
    # when the committed kick has no local connection to match yet.
    try:
        with websocket.app.state.database.connect() as connection:
            require(
                connection,
                websocket.state.user.id,
                vault_id,
                Permission.READ,
            )
    except NotVisible:
        return False
    return True


def _access_expiry_delay(websocket: WebSocket) -> float:
    remaining = (
        websocket.state.access_token_expires_at
        - websocket.app.state.clock.now()
    )
    return max(0.0, remaining.total_seconds())


def _current_seq(websocket: WebSocket, vault_id: str) -> int:
    with websocket.app.state.database.connect() as connection:
        return current_sequence(connection, vault_id)


async def _cancel(*tasks: asyncio.Task[object] | None) -> None:
    pending = [task for task in tasks if task is not None]
    for task in pending:
        if not task.done():
            task.cancel()
    if pending:
        # asyncio.wait, not gather: if *this* task is cancelled while waiting, gather re-raises a
        # child's message-less CancelledError, which an enclosing AnyIO cancel scope no longer
        # recognises as its own (the CI flake). wait() never alters the caller's cancellation.
        await asyncio.wait(pending)


async def _close_accepted(websocket: WebSocket, code: int) -> None:
    """Send one best-effort close on an accepted socket."""

    try:
        await websocket.close(code=code)
    except asyncio.CancelledError:
        raise
    except WebSocketDisconnect:
        return
    except WebSocketDisconnected as exc:
        if (
            websocket.client_state is WebSocketState.DISCONNECTED
            or websocket.application_state is WebSocketState.DISCONNECTED
        ):
            return
        _log_failure(exc)
    except Exception as exc:
        _log_failure(exc)
    else:
        return

    if (
        code != _INTERNAL_ERROR_CLOSE
        and websocket.client_state is not WebSocketState.DISCONNECTED
        and websocket.application_state is not WebSocketState.DISCONNECTED
    ):
        await _close_accepted(websocket, _INTERNAL_ERROR_CLOSE)


def _log_failure(exc: Exception) -> None:
    _log.error("feed websocket failed (%s)", type(exc).__name__)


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
        try:
            connection = await sockets.register(websocket, vault_id)
        except _FeedCapacityExceeded:
            await _close_accepted(websocket, _TRY_AGAIN_CLOSE)
            return
        except Exception as exc:
            _log_failure(exc)
            await _close_accepted(websocket, _INTERNAL_ERROR_CLOSE)
            return

        receiver: asyncio.Task[None] | None = None
        closed: asyncio.Task[bool] | None = None
        expiry: asyncio.Task[None] | None = None
        feed_wait: asyncio.Task[int] | None = None
        shutdown_code: int | None = None
        try:
            receiver = asyncio.create_task(_discard_client_messages(websocket))
            closed = asyncio.create_task(connection.closed.wait())
            expiry = asyncio.create_task(
                asyncio.sleep(_access_expiry_delay(websocket))
            )
            last_sent = await run_in_threadpool(
                _current_seq,
                websocket,
                vault_id,
            )
            if expiry.done() or not await run_in_threadpool(
                _authentication_is_live,
                websocket,
                vault_id,
            ):
                shutdown_code = _UNAUTHORIZED_CLOSE
            else:
                shutdown_code = sockets.requested_close_code(connection)

            if shutdown_code is None:
                await websocket.send_json({"type": "seq", "seq": last_sent})
                loop = asyncio.get_running_loop()
                next_ping = loop.time() + HEARTBEAT_SECONDS

                while True:
                    timeout = max(0.0, next_ping - loop.time())
                    feed_wait = asyncio.create_task(
                        notifier.wait(vault_id, last_sent, timeout)
                    )
                    done, _ = await asyncio.wait(
                        {feed_wait, receiver, closed, expiry},
                        return_when=asyncio.FIRST_COMPLETED,
                    )
                    if receiver in done:
                        receiver.result()
                        break

                    requested = sockets.requested_close_code(connection)
                    if closed in done or requested is not None:
                        shutdown_code = requested or _UNAUTHORIZED_CLOSE
                        break
                    if expiry in done:
                        shutdown_code = _UNAUTHORIZED_CLOSE
                        break

                    latest = feed_wait.result()
                    if not await run_in_threadpool(
                        _authentication_is_live,
                        websocket,
                        vault_id,
                    ):
                        shutdown_code = _UNAUTHORIZED_CLOSE
                        break
                    requested = sockets.requested_close_code(connection)
                    if requested is not None:
                        shutdown_code = requested
                        break
                    if latest > last_sent:
                        await websocket.send_json(
                            {"type": "seq", "seq": latest}
                        )
                        last_sent = latest
                    if loop.time() >= next_ping:
                        await websocket.send_json({"type": "ping"})
                        next_ping = loop.time() + HEARTBEAT_SECONDS
        except asyncio.CancelledError:
            raise
        except WebSocketDisconnect:
            pass
        except Exception as exc:
            _log_failure(exc)
            shutdown_code = _INTERNAL_ERROR_CLOSE
        finally:
            await _cancel(receiver, closed, expiry, feed_wait)
            try:
                if shutdown_code is not None:
                    await _close_accepted(websocket, shutdown_code)
            finally:
                connection.close_sent.set()
                await sockets.unregister(connection)

    return router
