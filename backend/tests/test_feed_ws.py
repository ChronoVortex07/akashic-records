from __future__ import annotations

import io
import json
import logging
import threading
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from typing import Any, Iterator

import pytest
from fastapi.routing import APIWebSocketRoute
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

import knowledge_api.feed_ws as feed_ws
from knowledge_api.app import create_app
from knowledge_api.clock import SystemClock
from knowledge_api.db import Database
from knowledge_api.guards import GUARDS
from knowledge_api.logs import JsonFormatter
from knowledge_api.sync.models import TreeOp
from tests.test_api_sync import FakeSyncClient, _sync_settings
from tests.test_api_v2 import _auth, _exchange, _user
from tests.test_route_inventory import walk_dependants, walk_routes


FEED_PROTOCOL = "akashic.feed.v1"
VAULT_ID = "10" * 16
OTHER_VAULT_ID = "11" * 16
UNKNOWN_VAULT_ID = "ff" * 16


@dataclass
class FeedCase:
    app: Any
    client: TestClient
    sync: FakeSyncClient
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


def _protocols(token: str) -> list[str]:
    return [FEED_PROTOCOL, f"akashic.bearer.{token}"]


def _url(vault_id: str = VAULT_ID) -> str:
    return f"/v2/vaults/{vault_id}/feed/ws"


def _close_code(client: TestClient, vault_id: str, protocols: list[str]) -> int:
    with pytest.raises(WebSocketDisconnect) as caught:
        with client.websocket_connect(_url(vault_id), subprotocols=protocols) as websocket:
            websocket.receive_json()
    return caught.value.code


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


def test_foreign_and_unknown_vaults_both_close_4401(feed_case: FeedCase) -> None:
    case = feed_case
    protocols = _protocols(case.owner_token)
    assert _close_code(case.client, OTHER_VAULT_ID, protocols) == 4401
    assert _close_code(case.client, UNKNOWN_VAULT_ID, protocols) == 4401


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
