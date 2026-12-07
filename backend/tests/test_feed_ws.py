from __future__ import annotations

import asyncio
import io
import json
import logging
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from dataclasses import dataclass
from datetime import timedelta
from typing import Any, Iterator

import pytest
from fastapi.routing import APIWebSocketRoute
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect, WebSocketState

import knowledge_api.feed_ws as feed_ws
from knowledge_api.app import create_app
from knowledge_api.audit import AuditLog
from knowledge_api.clock import SystemClock, format_utc
from knowledge_api.db import Database
from knowledge_api.guards import GUARDS
from knowledge_api.logs import JsonFormatter
from knowledge_api.sync.models import TreeOp
from knowledge_api.sync.kicks import drain_kicks
from knowledge_api.sync.shares import ShareService
from tests.conftest import FakeClock, make_share
from tests.test_api_sync import FakeSyncClient, _sync_settings
from tests.test_api_v2 import _auth, _exchange, _user
from tests.test_route_inventory import walk_dependants, walk_routes
from tests.test_sync_kicks import ControlledKickClock, RecordingSyncClient, kick_clock, record_share_commit


FEED_PROTOCOL = "akashic.feed.v1"
VAULT_ID = "10" * 16
OTHER_VAULT_ID = "11" * 16
UNKNOWN_VAULT_ID = "ff" * 16


@dataclass
class FeedCase:
    app: Any
    client: TestClient
    sync: FakeSyncClient | RecordingSyncClient
    owner_token: str
    owner_session_id: str
    owner_id: str


@pytest.fixture
def feed_case(settings, tmp_path, mailer) -> Iterator[FeedCase]:
    configured = _sync_settings(settings, tmp_path)
    Database(configured.data_dir / "akashic.db").migrate()
    sync = FakeSyncClient()
    app = create_app(
        configured,
        clock=SystemClock(),
        mailer=mailer,
        sync_client=sync,
    )
    with TestClient(app, raise_server_exceptions=False) as client:
        owner = _exchange(client, app, _user(app, "feed-owner"))
        other = _exchange(client, app, _user(app, "feed-other"))
        app.tree_service.create_vault(
            owner.user.id,
            owner.device_session_id,
            VAULT_ID,
            "Personal",
        )
        app.tree_service.create_vault(
            other.user.id,
            other.device_session_id,
            OTHER_VAULT_ID,
            "Other",
        )
        yield FeedCase(
            app=app,
            client=client,
            sync=sync,
            owner_token=owner.access_token,
            owner_session_id=owner.device_session_id,
            owner_id=owner.user.id,
        )


def _protocols(
    token: str,
    *,
    revision: int | str | None = None,
) -> list[str]:
    protocols = [FEED_PROTOCOL, f"akashic.bearer.{token}"]
    if revision is not None:
        protocols.append(f"akashic.client-revision.{revision}")
    return protocols


def _url(vault_id: str = VAULT_ID) -> str:
    return f"/v2/vaults/{vault_id}/feed/ws"


def _close_code(client: TestClient, vault_id: str, protocols: list[str]) -> int:
    with pytest.raises(WebSocketDisconnect) as caught:
        with client.websocket_connect(_url(vault_id), subprotocols=protocols) as websocket:
            websocket.receive_json()
    return caught.value.code


def _wait_for_no_admitted(sockets: feed_ws.FeedSockets) -> None:
    deadline = time.monotonic() + 5
    while sockets.admitted:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            pytest.fail(
                "timed out after 5 seconds waiting for feed sockets to unregister"
            )
        time.sleep(min(0.01, remaining))


def _create_folder(case: FeedCase, suffix: str) -> int:
    response = case.client.post(
        f"/v2/vaults/{VAULT_ID}/ops",
        headers=_auth(case.owner_token),
        json={
            "ops": [
                {
                    "op_id": suffix * 32,
                    "type": "create",
                    "node_id": (str(int(suffix, 16) + 1) * 2) * 16,
                    "parent_id": None,
                    "name": f"folder-{suffix}",
                    "kind": "folder",
                    "expected_revision": None,
                }
            ]
        },
    )
    assert response.status_code == 200, response.text
    return case.app.tree_service.get_tree(case.owner_id, VAULT_ID).seq


def test_feed_socket_sends_current_seq_then_new_seq_and_selects_only_feed_protocol(
    feed_case: FeedCase,
) -> None:
    case = feed_case
    current = case.app.tree_service.get_tree(case.owner_id, VAULT_ID).seq

    with case.client.websocket_connect(
        _url(), subprotocols=_protocols(case.owner_token)
    ) as websocket:
        assert websocket.accepted_subprotocol == FEED_PROTOCOL
        assert websocket.receive_json() == {"type": "seq", "seq": current}
        websocket.send_json({"ignored": True})

        moved = _create_folder(case, "4")
        assert moved > current
        assert websocket.receive_json() == {"type": "seq", "seq": moved}


def test_feed_socket_sends_ping_every_25_seconds(
    feed_case: FeedCase,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(feed_ws, "HEARTBEAT_SECONDS", 0.01)
    with feed_case.client.websocket_connect(
        _url(), subprotocols=_protocols(feed_case.owner_token)
    ) as websocket:
        assert websocket.receive_json()["type"] == "seq"
        assert websocket.receive_json() == {"type": "ping"}


def test_feed_socket_closes_at_access_token_expiry(
    feed_case: FeedCase,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    case = feed_case
    monkeypatch.setattr(feed_ws, "HEARTBEAT_SECONDS", 1.0)
    clock = FakeClock(case.app.clock.now())
    case.app.clock = clock
    case.app.fastapi.state.clock = clock
    case.app.session_service._clock = clock
    with case.app.database.connect() as connection:
        connection.execute(
            "UPDATE access_tokens SET expires_at = ? WHERE device_session_id = ?",
            (
                format_utc(clock.now() + timedelta(seconds=0.02)),
                case.owner_session_id,
            ),
        )

    with case.client.websocket_connect(
        _url(), subprotocols=_protocols(case.owner_token)
    ) as websocket:
        assert websocket.receive_json()["type"] == "seq"
        clock.advance(1)
        started = time.monotonic()
        with pytest.raises(WebSocketDisconnect) as caught:
            websocket.receive_json()

    assert caught.value.code == 4401
    assert time.monotonic() - started < 0.5


@pytest.mark.parametrize(
    "protocols",
    [
        [FEED_PROTOCOL],
        [FEED_PROTOCOL, "akashic.bearer.not-a-token"],
    ],
    ids=["missing", "invalid"],
)
def test_missing_and_invalid_tokens_close_4401(
    feed_case: FeedCase,
    protocols: list[str],
) -> None:
    assert _close_code(feed_case.client, VAULT_ID, protocols) == 4401


def test_revoked_token_closes_4401(feed_case: FeedCase) -> None:
    case = feed_case
    case.app.session_service.sign_out(case.owner_session_id)
    assert _close_code(case.client, VAULT_ID, _protocols(case.owner_token)) == 4401


@pytest.mark.parametrize("revocation", ["session", "user"])
def test_wakeup_closes_revoked_feed_without_a_delivered_kick(
    feed_case: FeedCase,
    monkeypatch: pytest.MonkeyPatch,
    revocation: str,
) -> None:
    case = feed_case
    monkeypatch.setattr(feed_ws, "HEARTBEAT_SECONDS", 0.01)
    with case.client.websocket_connect(
        _url(), subprotocols=_protocols(case.owner_token)
    ) as websocket:
        assert websocket.receive_json()["type"] == "seq"
        with case.app.database.connect() as connection:
            if revocation == "session":
                connection.execute(
                    "UPDATE device_sessions SET revoked_at = ? WHERE id = ?",
                    (format_utc(case.app.clock.now()), case.owner_session_id),
                )
            else:
                connection.execute(
                    "UPDATE users SET status = 'suspended' WHERE id = ?",
                    (case.owner_id,),
                )
        with pytest.raises(WebSocketDisconnect) as caught:
            websocket.receive_json()

    assert caught.value.code == 4401
    with case.app.database.connect() as connection:
        outbox = connection.execute(
            """SELECT done_at FROM kick_outbox
               WHERE kind = ? AND target_id = ?
               ORDER BY id DESC LIMIT 1""",
            (
                revocation,
                case.owner_session_id if revocation == "session" else case.owner_id,
            ),
        ).fetchone()
    assert outbox is not None and outbox["done_at"] is None


def test_foreign_and_unknown_vaults_both_close_4401(feed_case: FeedCase) -> None:
    case = feed_case
    protocols = _protocols(case.owner_token)
    assert _close_code(case.client, OTHER_VAULT_ID, protocols) == 4401
    assert _close_code(case.client, UNKNOWN_VAULT_ID, protocols) == 4401


def test_legacy_socket_enforces_root_revision_and_preserves_folder_compatibility(
    feed_case: FeedCase,
) -> None:
    case = feed_case
    file_root = "12" * 16
    case.app.root_service.create_root(
        case.owner_id,
        case.owner_session_id,
        root_id=file_root,
        name="file.md",
        kind="file",
    )

    assert _close_code(case.client, file_root, _protocols(case.owner_token)) == 4401

    with case.client.websocket_connect(
        _url(file_root),
        subprotocols=_protocols(case.owner_token, revision=6),
    ) as file_websocket:
        assert file_websocket.receive_json() == {"type": "seq", "seq": 0}

    with case.client.websocket_connect(
        _url(),
        subprotocols=_protocols(case.owner_token),
    ) as folder_websocket:
        assert folder_websocket.receive_json() == {"type": "seq", "seq": 0}


def test_overlong_all_digit_revision_is_concealed_as_4401(
    feed_case: FeedCase,
) -> None:
    protocols = _protocols(feed_case.owner_token, revision="9" * 5_000)
    assert _close_code(feed_case.client, VAULT_ID, protocols) == 4401


@pytest.mark.parametrize("bearer_offered", [False, True], ids=["empty", "bearer-only"])
def test_missing_public_protocol_accepts_without_subprotocol_then_closes_4401(
    feed_case: FeedCase,
    bearer_offered: bool,
) -> None:
    protocols = (
        [f"akashic.bearer.{feed_case.owner_token}"] if bearer_offered else []
    )
    with feed_case.client.websocket_connect(
        _url(), subprotocols=protocols
    ) as websocket:
        assert websocket.accepted_subprotocol is None
        with pytest.raises(WebSocketDisconnect) as caught:
            websocket.receive_json()

    assert caught.value.code == 4401


def test_sync_disabled_closes_4401_like_an_invisible_vault(client: TestClient, app) -> None:
    pair = _exchange(client, app)
    assert _close_code(client, UNKNOWN_VAULT_ID, _protocols(pair.access_token)) == 4401


def test_sign_out_closes_socket_before_response_returns(feed_case: FeedCase) -> None:
    case = feed_case
    remote_kick_started = threading.Event()
    allow_remote_kick = threading.Event()

    def blocking_kick(
        kind: str,
        target_id: str,
        *,
        timeout: float | None = None,
    ) -> None:
        del kind, target_id, timeout
        remote_kick_started.set()
        assert allow_remote_kick.wait(5)

    case.sync.kick = blocking_kick  # type: ignore[method-assign]
    with case.client.websocket_connect(
        _url(), subprotocols=_protocols(case.owner_token)
    ) as websocket:
        websocket.receive_json()
        request_client = TestClient(case.app, raise_server_exceptions=False)
        with ThreadPoolExecutor(max_workers=1) as executor:
            response_future = executor.submit(
                request_client.post,
                "/v2/auth/sign-out",
                headers=_auth(case.owner_token),
            )
            try:
                assert remote_kick_started.wait(2)
                with pytest.raises(WebSocketDisconnect) as caught:
                    websocket.receive_json()
                assert caught.value.code == 4401
                assert not response_future.done()
            finally:
                allow_remote_kick.set()
            response = response_future.result(timeout=2)

    assert response.status_code == 200
    assert response.json() == {"signed_out": True}


def test_sign_out_during_registration_closes_before_any_sequence(
    feed_case: FeedCase,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    case = feed_case
    registration_started = threading.Event()
    allow_registration = threading.Event()
    original_register = case.app.feed_sockets.register

    async def paused_register(websocket, vault_id):
        registration_started.set()
        assert await asyncio.to_thread(allow_registration.wait, 2)
        return await original_register(websocket, vault_id)

    monkeypatch.setattr(case.app.feed_sockets, "register", paused_register)

    with case.client.websocket_connect(
        _url(), subprotocols=_protocols(case.owner_token)
    ) as websocket:
        assert registration_started.wait(2)
        request_client = TestClient(case.app, raise_server_exceptions=False)
        try:
            response = request_client.post(
                "/v2/auth/sign-out",
                headers=_auth(case.owner_token),
            )
        finally:
            allow_registration.set()
        assert response.status_code == 200
        with pytest.raises(WebSocketDisconnect) as caught:
            websocket.receive_json()

    assert caught.value.code == 4401


def test_share_removal_during_registration_closes_before_any_sequence(
    feed_case: FeedCase,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    case = feed_case
    member = _exchange(case.client, case.app, _user(case.app, "14" * 16))
    make_share(case.app.database, VAULT_ID, member.user.id, "editor")
    registration_started = threading.Event()
    allow_registration = threading.Event()
    original_register = case.app.feed_sockets.register

    async def paused_register(websocket, vault_id):
        registration_started.set()
        assert await asyncio.to_thread(allow_registration.wait, 2)
        return await original_register(websocket, vault_id)

    monkeypatch.setattr(case.app.feed_sockets, "register", paused_register)
    with case.client.websocket_connect(_url(), subprotocols=_protocols(member.access_token)) as websocket:
        assert registration_started.wait(2)
        try:
            shares = ShareService(case.app.database, AuditLog(case.app.database, case.app.clock), case.app.clock)
            shares.remove(case.owner_id, case.owner_session_id, VAULT_ID, member.user.id)
            assert drain_kicks(case.app.database, case.sync, case.app.clock, case.app.feed_sockets) == 1
        finally:
            allow_registration.set()
        with pytest.raises(WebSocketDisconnect) as caught:
            websocket.receive_json()
        assert caught.value.code == 4401


def test_fifth_session_socket_evicts_oldest_with_4409(
    feed_case: FeedCase,
) -> None:
    case = feed_case
    sockets = feed_ws.FeedSockets(global_limit=10)
    case.app.fastapi.state.feed_sockets = sockets
    case.app.feed_sockets = sockets

    with ExitStack() as stack:
        websockets = []
        for _ in range(5):
            websocket = stack.enter_context(
                case.client.websocket_connect(
                    _url(), subprotocols=_protocols(case.owner_token)
                )
            )
            websockets.append(websocket)
            websocket.receive_json()

        with pytest.raises(WebSocketDisconnect) as caught:
            websockets[0].receive_json()
        assert caught.value.code == 4409

        moved = _create_folder(case, "6")
        assert websockets[1].receive_json() == {"type": "seq", "seq": moved}


def test_global_socket_saturation_closes_1013_and_recovers(
    feed_case: FeedCase,
) -> None:
    case = feed_case
    sockets = feed_ws.FeedSockets(per_session_limit=4, global_limit=1)
    case.app.fastapi.state.feed_sockets = sockets
    case.app.feed_sockets = sockets

    with case.client.websocket_connect(
        _url(), subprotocols=_protocols(case.owner_token)
    ) as admitted:
        admitted.receive_json()
        assert _close_code(case.client, VAULT_ID, _protocols(case.owner_token)) == 1013
        admitted.close()

    _wait_for_no_admitted(sockets)

    with case.client.websocket_connect(
        _url(), subprotocols=_protocols(case.owner_token)
    ) as recovered:
        assert recovered.receive_json()["type"] == "seq"


@pytest.mark.parametrize("retry", [False, True], ids=["request-drain", "retry"])
def test_user_root_kick_closes_only_that_root_feed(
    settings, tmp_path, mailer, kick_clock: ControlledKickClock,
    monkeypatch: pytest.MonkeyPatch, retry: bool,
) -> None:
    clock = kick_clock
    configured = _sync_settings(settings, tmp_path)
    Database(configured.data_dir / "akashic.db").migrate()
    sync = RecordingSyncClient(clock, fail_first=retry)
    app = create_app(configured, clock=clock, mailer=mailer, sync_client=sync)
    committed = record_share_commit(app, clock, monkeypatch)
    closed_at: list[float] = []
    send = feed_ws.WebSocket.send

    async def record_close(websocket, message):
        closing = message["type"] == "websocket.close" and message.get("code") == 4401
        if closing:
            clock.advance(0.125)
        await send(websocket, message)
        if closing:
            # Observe the close frame after the real ASGI send, not a close request
            # or outbox done_at (which is stamped before delivery).
            closed_at.append(clock.monotonic())

    monkeypatch.setattr(feed_ws.WebSocket, "send", record_close)
    close_matching = app.feed_sockets.close_matching
    local_attempts = 0

    def fail_first_close(kind, target_id):
        nonlocal local_attempts
        local_attempts += 1
        if retry and local_attempts == 1:
            raise TimeoutError("temporary feed close failure")
        close_matching(kind, target_id)

    monkeypatch.setattr(app.feed_sockets, "close_matching", fail_first_close)
    with ExitStack() as stack:
        client = stack.enter_context(TestClient(app))
        owner = _exchange(client, app, _user(app, "feed-owner"))
        case = FeedCase(app, client, sync, owner.access_token, owner.device_session_id, owner.user.id)
        app.tree_service.create_vault(case.owner_id, case.owner_session_id, VAULT_ID, "Shared")
        member = _exchange(client, app, _user(app, "13" * 16))
        own_vault = "12" * 16
        app.tree_service.create_vault(member.user.id, member.device_session_id, own_vault, "Own")
        make_share(app.database, VAULT_ID, member.user.id, "editor")
        sockets = []
        for token, vault in [
            (member.access_token, VAULT_ID),
            (member.access_token, VAULT_ID),
            (member.access_token, own_vault),
            (case.owner_token, VAULT_ID),
        ]:
            socket = stack.enter_context(case.client.websocket_connect(_url(vault), subprotocols=_protocols(token)))
            assert socket.receive_json()["type"] == "seq"
            sockets.append(socket)
        response = client.put(
            f"/v2/vaults/{VAULT_ID}/people/{member.user.id}",
            headers=_auth(case.owner_token), json={"role": "viewer"},
        )
        assert response.status_code == 200, response.text
        assert len(committed) == 1
        assert len(sync.calls) == local_attempts == 1
        assert len(closed_at) == (0 if retry else 2)
        assert bool(sync.delivered_at) is not retry
        assert client.portal is not None
        client.portal.call(clock.run_until, lambda: len(closed_at) == 2 and bool(sync.delivered_at))
        assert len(closed_at) == 2, "the application's kick loop never closed the matching feeds"
        assert all(0 < closed - committed[0] <= 5 for closed in closed_at), closed_at
        assert sync.delivered_at and 0 < sync.delivered_at[0] - committed[0] <= 5
        expected = [("user_root", f"{member.user.id}:{VAULT_ID}")] * (2 if retry else 1)
        assert sync.calls == expected
        assert drain_kicks(app.database, sync, clock, app.feed_sockets) == 0
        assert sync.calls == expected
        # Assert registration state first so a missing kick fails without blocking receive.
        assert case.app.feed_sockets.admitted == 2
        for socket in sockets[:2]:
            with pytest.raises(WebSocketDisconnect) as caught:
                socket.receive_json()
            assert caught.value.code == 4401
        moved = _create_folder(case, "5")
        assert sockets[3].receive_json() == {"type": "seq", "seq": moved}
        case.app.tree_service.apply_ops(member.user.id, member.device_session_id, own_vault, [
            TreeOp(op_id="a" * 32, type="create", node_id="b" * 32, name="Own folder", kind="folder"),
        ])
        assert sockets[2].receive_json()["type"] == "seq"


@pytest.mark.parametrize("kind", ["user_root", "user_vault"])
def test_both_root_kick_spellings_drain_to_the_matching_feed(
    feed_case: FeedCase,
    kind: str,
) -> None:
    case = feed_case
    target_id = f"{case.owner_id}:{VAULT_ID}"
    with case.client.websocket_connect(
        _url(), subprotocols=_protocols(case.owner_token)
    ) as websocket:
        websocket.receive_json()
        now = format_utc(case.app.clock.now())
        with case.app.database.connect() as connection:
            connection.execute(
                """INSERT INTO kick_outbox
                   (kind, target_id, created_at, next_attempt_at)
                   VALUES (?, ?, ?, ?)""",
                (kind, target_id, now, now),
            )
        assert drain_kicks(
            case.app.database,
            case.sync,
            case.app.clock,
            case.app.feed_sockets,
        ) == 1
        _wait_for_no_admitted(case.app.feed_sockets)
        with pytest.raises(WebSocketDisconnect) as caught:
            websocket.receive_json()
        assert caught.value.code == 4401


def test_user_kicks_close_feed_sockets_and_node_kicks_are_ignored(
    feed_case: FeedCase,
) -> None:
    case = feed_case
    with case.client.websocket_connect(
        _url(), subprotocols=_protocols(case.owner_token)
    ) as websocket:
        websocket.receive_json()
        with ThreadPoolExecutor(max_workers=1) as executor:
            executor.submit(
                case.app.feed_sockets.close_matching,
                "node",
                "ab" * 16,
            ).result(timeout=2)

        moved = _create_folder(case, "5")
        assert websocket.receive_json() == {"type": "seq", "seq": moved}

        with ThreadPoolExecutor(max_workers=1) as executor:
            executor.submit(
                case.app.feed_sockets.close_matching,
                "user",
                case.owner_id,
            ).result(timeout=2)
        with pytest.raises(WebSocketDisconnect) as caught:
            websocket.receive_json()
        assert caught.value.code == 4401


def test_unexpected_runtime_failure_logs_type_only_and_closes_1011(
    feed_case: FeedCase,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    case = feed_case

    def fail_current_seq(websocket, vault_id):
        del websocket, vault_id
        raise RuntimeError(f"sensitive credential: {case.owner_token}")

    monkeypatch.setattr(feed_ws, "_current_seq", fail_current_seq)
    with caplog.at_level(logging.ERROR, logger="knowledge_api.feed_ws"):
        with case.client.websocket_connect(
            _url(), subprotocols=_protocols(case.owner_token)
        ) as websocket:
            with pytest.raises(WebSocketDisconnect) as caught:
                websocket.receive_json()

    assert caught.value.code == 1011
    messages = [
        record.getMessage()
        for record in caplog.records
        if record.name == "knowledge_api.feed_ws"
    ]
    assert messages == ["feed websocket failed (RuntimeError)"]
    assert case.owner_token not in caplog.text


def test_unexpected_failure_with_pending_close_logs_type_only_and_closes_1011(
    feed_case: FeedCase,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    case = feed_case
    sockets = case.app.feed_sockets
    original_register = sockets.register

    async def register_with_pending_close(websocket, vault_id):
        connection = await original_register(websocket, vault_id)
        sockets.close_matching("session", case.owner_session_id)
        return connection

    def fail_current_seq(websocket, vault_id):
        del websocket, vault_id
        raise ValueError(f"sensitive credential: {case.owner_token}")

    monkeypatch.setattr(sockets, "register", register_with_pending_close)
    monkeypatch.setattr(feed_ws, "_current_seq", fail_current_seq)
    with caplog.at_level(logging.ERROR, logger="knowledge_api.feed_ws"):
        with case.client.websocket_connect(
            _url(), subprotocols=_protocols(case.owner_token)
        ) as websocket:
            with pytest.raises(WebSocketDisconnect) as caught:
                websocket.receive_json()

    assert caught.value.code == 1011
    messages = [
        record.getMessage()
        for record in caplog.records
        if record.name == "knowledge_api.feed_ws"
    ]
    assert messages == ["feed websocket failed (ValueError)"]
    assert case.owner_token not in caplog.text


def test_unexpected_runtime_failure_during_shutdown_is_logged(
    caplog: pytest.LogCaptureFixture,
) -> None:
    secret = "shutdown-sensitive-value"

    class FailingCloseSocket:
        client_state = WebSocketState.CONNECTED
        application_state = WebSocketState.CONNECTED

        def __init__(self) -> None:
            self.close_codes: list[int] = []

        async def close(self, *, code: int) -> None:
            self.close_codes.append(code)
            if len(self.close_codes) == 1:
                raise RuntimeError(secret)
            self.application_state = WebSocketState.DISCONNECTED

    websocket = FailingCloseSocket()
    with caplog.at_level(logging.ERROR, logger="knowledge_api.feed_ws"):
        asyncio.run(feed_ws._close_accepted(websocket, 4401))

    assert websocket.close_codes == [4401, 1011]
    messages = [
        record.getMessage()
        for record in caplog.records
        if record.name == "knowledge_api.feed_ws"
    ]
    assert messages == ["feed websocket failed (RuntimeError)"]
    assert secret not in caplog.text


def test_genuine_client_disconnect_is_not_logged_as_error(
    feed_case: FeedCase,
    caplog: pytest.LogCaptureFixture,
) -> None:
    with caplog.at_level(logging.ERROR, logger="knowledge_api.feed_ws"):
        with feed_case.client.websocket_connect(
            _url(), subprotocols=_protocols(feed_case.owner_token)
        ) as websocket:
            assert websocket.receive_json()["type"] == "seq"
            websocket.close()

    assert [
        record
        for record in caplog.records
        if record.name == "knowledge_api.feed_ws" and record.levelno >= logging.ERROR
    ] == []


def test_feed_websocket_route_declares_device_session_ws_guard(feed_case: FeedCase) -> None:
    routes = [
        route
        for route in walk_routes(feed_case.app.fastapi.routes)
        if isinstance(route, APIWebSocketRoute)
        and route.path == "/v2/vaults/{vault_id}/feed/ws"
    ]
    assert len(routes) == 1
    guards = [
        dependant.call
        for dependant in walk_dependants(routes[0].dependant)
        if dependant.call in GUARDS
    ]
    assert [guard.__name__ for guard in guards] == ["device_session_ws"]


def test_websocket_access_log_has_session_id_without_token(feed_case: FeedCase) -> None:
    case = feed_case
    output = io.StringIO()
    handler = logging.StreamHandler(output)
    handler.setFormatter(JsonFormatter())
    access_logger = logging.getLogger("knowledge_api.access")
    previous_level = access_logger.level
    access_logger.setLevel(logging.INFO)
    access_logger.addHandler(handler)
    try:
        with case.client.websocket_connect(
            _url(), subprotocols=_protocols(case.owner_token)
        ) as websocket:
            websocket.receive_json()
    finally:
        access_logger.removeHandler(handler)
        access_logger.setLevel(previous_level)

    emitted = output.getvalue().strip().splitlines()
    assert len(emitted) == 1
    payload = json.loads(emitted[0])
    assert payload["session_id"] == case.owner_session_id
    assert payload["method"] == "WS"
    assert payload["path"] == _url()
    assert payload["status"] == 101
    assert case.owner_token not in emitted[0]
    assert "akashic.bearer" not in emitted[0]


def test_cancel_keeps_an_enclosing_cancel_scope_cancellation_recognisable() -> None:
    """CI flake root cause: gather() re-raised a child's message-less CancelledError, so the
    test client's AnyIO scope did not recognise its own cancellation and the portal future
    ended cancelled. Waiting for already-cancelled helpers must not rewrite the caller's
    cancellation."""
    import anyio

    async def scenario() -> bool:
        with anyio.CancelScope() as scope:
            child = asyncio.create_task(asyncio.sleep(60))
            await asyncio.sleep(0)  # let the child start waiting
            asyncio.get_running_loop().call_soon(scope.cancel)
            await feed_ws._cancel(child)
            await asyncio.sleep(60)  # unreachable when the scope's cancellation is absorbed
        return scope.cancelled_caught

    assert asyncio.run(scenario()) is True
