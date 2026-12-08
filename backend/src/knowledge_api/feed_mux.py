"""One authenticated WebSocket carrying many root feeds and the account feed."""

from __future__ import annotations

import asyncio
import json
import re
from typing import Any

from fastapi import APIRouter, Depends, WebSocket
from starlette.concurrency import run_in_threadpool
from starlette.websockets import WebSocketDisconnect

from .errors import ApiError
from .feed_ws import (
    HEARTBEAT_SECONDS,
    _FeedCapacityExceeded,
    _FeedConnection,
    _access_expiry_delay,
    _cancel,
    _close_accepted,
    _log_failure,
    _session_authentication_is_live,
    FeedSockets,
)
from .guards import FEED_MUX_SUBPROTOCOL, device_session_mux_ws
from .sync.feed_store import current_sequence
from .sync.policy import NotVisible, Permission, require
from .sync.roots import require_root_revision

_MALFORMED_CLOSE = 4400
_UNAUTHORIZED_CLOSE = 4401
_TRY_AGAIN_CLOSE = 1013
_INTERNAL_ERROR_CLOSE = 1011
_ID_RE = re.compile(r"[0-9a-f]{32}")


class _MalformedFrame(Exception):
    pass


def _command(message: dict[str, Any]) -> tuple[str, str] | None:
    if message["type"] == "websocket.disconnect":
        return None
    if message["type"] != "websocket.receive" or message.get("text") is None:
        raise _MalformedFrame
    try:
        value = json.loads(message["text"])
    except (TypeError, json.JSONDecodeError) as exc:
        raise _MalformedFrame from exc
    if (
        not isinstance(value, dict)
        or set(value) != {"type", "root_id"}
        or not isinstance(value.get("type"), str)
        or value.get("type") not in {"subscribe", "unsubscribe"}
        or not isinstance(value.get("root_id"), str)
        or _ID_RE.fullmatch(value["root_id"]) is None
    ):
        raise _MalformedFrame
    return value["type"], value["root_id"]


def _root_snapshot(websocket: WebSocket, root_id: str) -> int | None:
    """Return an authorized sequence without distinguishing denial reasons."""

    if not _session_authentication_is_live(websocket):
        return None
    try:
        with websocket.app.state.database.connect() as connection:
            connection.execute("BEGIN")
            require(
                connection,
                websocket.state.user.id,
                root_id,
                Permission.READ,
            )
            require_root_revision(
                connection,
                root_id,
                websocket.state.client_revision,
            )
            return current_sequence(connection, root_id)
    except (ApiError, NotVisible):
        return None


def _account_snapshot(websocket: WebSocket) -> int | None:
    if not _session_authentication_is_live(websocket):
        return None
    with websocket.app.state.database.connect() as connection:
        row = connection.execute(
            "SELECT sequence FROM account_feed_state WHERE user_id = ?",
            (websocket.state.user.id,),
        ).fetchone()
    return 0 if row is None else int(row["sequence"])


async def _denied(websocket: WebSocket, root_id: str) -> None:
    await websocket.send_json({"type": "denied", "root_id": root_id})


async def _subscribe(
    websocket: WebSocket,
    sockets: FeedSockets,
    connection: _FeedConnection,
    root_id: str,
) -> int | None:
    # The first check rejects obvious denials before the root enters the registry.
    if await run_in_threadpool(_root_snapshot, websocket, root_id) is None:
        await _denied(websocket, root_id)
        return None
    if not await run_in_threadpool(
        sockets.begin_subscription,
        connection,
        root_id,
    ):
        await _denied(websocket, root_id)
        return None

    # Once pending, a concurrent user_root kick can remove the registration. The
    # second policy check also catches a committed removal whose kick arrived just
    # before registration.
    sequence = await run_in_threadpool(_root_snapshot, websocket, root_id)
    if sequence is None or not await run_in_threadpool(
        sockets.finish_subscription,
        connection,
        root_id,
    ):
        await run_in_threadpool(sockets.unsubscribe, connection, root_id)
        await _denied(websocket, root_id)
        return None

    await websocket.send_json(
        {"type": "seq", "root_id": root_id, "seq": sequence}
    )
    return sequence


def build_feed_mux_router() -> APIRouter:
    router = APIRouter(prefix="/v2")

    @router.websocket(
        "/feed/ws",
        dependencies=[Depends(device_session_mux_ws)],
    )
    async def feed_mux_socket(websocket: WebSocket) -> None:
        notifier = websocket.app.state.feed_notifier
        sockets: FeedSockets = websocket.app.state.feed_sockets
        await websocket.accept(subprotocol=FEED_MUX_SUBPROTOCOL)
        try:
            connection = await sockets.register(websocket, None)
        except _FeedCapacityExceeded:
            await _close_accepted(websocket, _TRY_AGAIN_CLOSE)
            return
        except Exception as exc:
            _log_failure(exc)
            await _close_accepted(websocket, _INTERNAL_ERROR_CLOSE)
            return

        receiver: asyncio.Task[dict[str, Any]] | None = None
        closed: asyncio.Task[bool] | None = None
        expiry: asyncio.Task[None] | None = None
        changed: asyncio.Task[bool] | None = None
        account_wait: asyncio.Task[int] | None = None
        ping: asyncio.Task[None] | None = None
        root_waits: dict[str, asyncio.Task[int]] = {}
        last_sent: dict[str, int] = {}
        shutdown_code: int | None = None
        try:
            closed = asyncio.create_task(connection.closed.wait())
            expiry = asyncio.create_task(
                asyncio.sleep(_access_expiry_delay(websocket))
            )
            account_sequence = await run_in_threadpool(
                _account_snapshot,
                websocket,
            )
            if account_sequence is None:
                shutdown_code = _UNAUTHORIZED_CLOSE
            else:
                shutdown_code = sockets.requested_close_code(connection)

            if shutdown_code is None:
                await websocket.send_json(
                    {"type": "account", "seq": account_sequence}
                )
                receiver = asyncio.create_task(websocket.receive())
                changed = asyncio.create_task(connection.changed.wait())
                account_wait = asyncio.create_task(
                    notifier.wait_account(
                        connection.user_id,
                        account_sequence,
                        HEARTBEAT_SECONDS * 4,
                    )
                )
                ping = asyncio.create_task(asyncio.sleep(HEARTBEAT_SECONDS))

                while True:
                    waiters: set[asyncio.Task[Any]] = {
                        receiver,
                        closed,
                        expiry,
                        changed,
                        account_wait,
                        ping,
                        *root_waits.values(),
                    }
                    done, _ = await asyncio.wait(
                        waiters,
                        return_when=asyncio.FIRST_COMPLETED,
                    )

                    requested = sockets.requested_close_code(connection)
                    if closed in done or requested is not None:
                        shutdown_code = requested or _UNAUTHORIZED_CLOSE
                        break
                    if expiry in done:
                        shutdown_code = _UNAUTHORIZED_CLOSE
                        break

                    if changed in done:
                        connection.changed.clear()
                        for root_id in sockets.take_revocations(connection):
                            task = root_waits.pop(root_id, None)
                            if task is not None:
                                await _cancel(task)
                            last_sent.pop(root_id, None)
                            await websocket.send_json(
                                {"type": "revoked", "root_id": root_id}
                            )
                        changed = asyncio.create_task(connection.changed.wait())

                    if receiver in done:
                        try:
                            command = _command(receiver.result())
                        except _MalformedFrame:
                            shutdown_code = _MALFORMED_CLOSE
                            break
                        if command is None:
                            break
                        kind, root_id = command
                        if kind == "subscribe":
                            sequence = await _subscribe(
                                websocket,
                                sockets,
                                connection,
                                root_id,
                            )
                            if sequence is not None:
                                previous = root_waits.pop(root_id, None)
                                if previous is not None:
                                    await _cancel(previous)
                                last_sent[root_id] = sequence
                                root_waits[root_id] = asyncio.create_task(
                                    notifier.wait(
                                        root_id,
                                        sequence,
                                        HEARTBEAT_SECONDS * 4,
                                    )
                                )
                        else:
                            await run_in_threadpool(
                                sockets.unsubscribe,
                                connection,
                                root_id,
                            )
                            previous = root_waits.pop(root_id, None)
                            if previous is not None:
                                await _cancel(previous)
                            last_sent.pop(root_id, None)
                        receiver = asyncio.create_task(websocket.receive())

                    if account_wait in done:
                        latest_account = await run_in_threadpool(
                            _account_snapshot,
                            websocket,
                        )
                        if latest_account is None:
                            shutdown_code = _UNAUTHORIZED_CLOSE
                            break
                        if latest_account > account_sequence:
                            await websocket.send_json(
                                {"type": "account", "seq": latest_account}
                            )
                            account_sequence = latest_account
                        account_wait = asyncio.create_task(
                            notifier.wait_account(
                                connection.user_id,
                                account_sequence,
                                HEARTBEAT_SECONDS * 4,
                            )
                        )

                    completed_roots = [
                        root_id
                        for root_id, task in root_waits.items()
                        if task in done
                    ]
                    for root_id in completed_roots:
                        root_waits.pop(root_id)
                        if not sockets.is_subscribed(connection, root_id):
                            last_sent.pop(root_id, None)
                            continue
                        latest = await run_in_threadpool(
                            _root_snapshot,
                            websocket,
                            root_id,
                        )
                        if latest is None:
                            await run_in_threadpool(
                                sockets.unsubscribe,
                                connection,
                                root_id,
                            )
                            last_sent.pop(root_id, None)
                            await websocket.send_json(
                                {"type": "revoked", "root_id": root_id}
                            )
                            continue
                        previous = last_sent[root_id]
                        if latest > previous:
                            await websocket.send_json(
                                {
                                    "type": "seq",
                                    "root_id": root_id,
                                    "seq": latest,
                                }
                            )
                            last_sent[root_id] = latest
                        root_waits[root_id] = asyncio.create_task(
                            notifier.wait(
                                root_id,
                                last_sent[root_id],
                                HEARTBEAT_SECONDS * 4,
                            )
                        )

                    if ping in done:
                        await websocket.send_json({"type": "ping"})
                        ping = asyncio.create_task(
                            asyncio.sleep(HEARTBEAT_SECONDS)
                        )
        except asyncio.CancelledError:
            raise
        except WebSocketDisconnect:
            pass
        except Exception as exc:
            _log_failure(exc)
            shutdown_code = _INTERNAL_ERROR_CLOSE
        finally:
            await _cancel(
                receiver,
                closed,
                expiry,
                changed,
                account_wait,
                ping,
                *root_waits.values(),
            )
            try:
                if shutdown_code is not None:
                    await _close_accepted(websocket, shutdown_code)
            finally:
                connection.close_sent.set()
                await sockets.unregister(connection)

    return router
