from __future__ import annotations

import json
import threading
from concurrent.futures import ThreadPoolExecutor

import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

import knowledge_api.feed_mux as feed_mux
from knowledge_api.clock import format_utc
from knowledge_api.feed_ws import FeedSockets
from knowledge_api.sync.models import TreeOp
from tests.conftest import make_share
from tests.test_api_v2 import _auth, _exchange, _user
from tests.test_feed_ws import (
    FeedCase,
    VAULT_ID,
    _protocols as _legacy_protocols,
    _url as _legacy_url,
    feed_case,
)


MUX_PROTOCOL = "akashic.feed.v2"
REVISION_PROTOCOL = "akashic.client-revision.6"
MUX_URL = "/v2/feed/ws"


def _protocols(token: str, *, revision: bool = True) -> list[str]:
    protocols = [MUX_PROTOCOL, f"akashic.bearer.{token}"]
    if revision:
        protocols.append(REVISION_PROTOCOL)
    return protocols


def _create_root(case: FeedCase, root_id: str, name: str) -> None:
    case.app.tree_service.create_vault(
        case.owner_id,
        case.owner_session_id,
        root_id,
        name,
    )


def _mutate_root(case: FeedCase, root_id: str, digit: str) -> int:
    case.app.tree_service.apply_ops(
        case.owner_id,
        case.owner_session_id,
        root_id,
        [
            TreeOp(
                op_id=digit * 32,
                type="create",
                node_id=f"{int(digit, 16) + 1:032x}",
                name=f"folder-{digit}",
                kind="folder",
            )
        ],
    )
    return case.app.tree_service.get_tree(case.owner_id, root_id).seq


def _subscribe(websocket, root_id: str) -> dict[str, object]:
    websocket.send_json({"type": "subscribe", "root_id": root_id})
    return websocket.receive_json()


def test_one_socket_carries_many_roots(feed_case: FeedCase) -> None:
    roots = [VAULT_ID, "20" * 16, "21" * 16]
    _create_root(feed_case, roots[1], "Second")
    _create_root(feed_case, roots[2], "Third")

    with feed_case.client.websocket_connect(
        MUX_URL,
        subprotocols=_protocols(feed_case.owner_token),
    ) as websocket:
        assert websocket.accepted_subprotocol == MUX_PROTOCOL
        assert websocket.receive_json()["type"] == "account"
        for root_id in roots:
            assert _subscribe(websocket, root_id) == {
                "type": "seq",
                "root_id": root_id,
                "seq": 0,
            }

        for root_id, digit in zip(roots, ("4", "5", "6"), strict=True):
            sequence = _mutate_root(feed_case, root_id, digit)
            assert websocket.receive_json() == {
                "type": "seq",
                "root_id": root_id,
                "seq": sequence,
            }


def test_denied_is_identical_for_unknown_trashed_and_forbidden_roots(
    feed_case: FeedCase,
) -> None:
    root_id = "22" * 16
    with feed_case.client.websocket_connect(
        MUX_URL,
        subprotocols=_protocols(feed_case.owner_token),
    ) as websocket:
        websocket.receive_json()
        websocket.send_json({"type": "subscribe", "root_id": root_id})
        unknown = websocket.receive_text()

        with feed_case.app.database.connect() as connection:
            other_owner = connection.execute(
                "SELECT owner_id FROM vaults WHERE id = ?", ("11" * 16,)
            ).fetchone()["owner_id"]
            now = format_utc(feed_case.app.clock.now())
            connection.execute(
                """INSERT INTO vaults(id, owner_id, name, created_at, updated_at)
                   VALUES (?, ?, 'Private', ?, ?)""",
                (root_id, other_owner, now, now),
            )
        websocket.send_json({"type": "subscribe", "root_id": root_id})
        forbidden = websocket.receive_text()

        with feed_case.app.database.connect() as connection:
            now = format_utc(feed_case.app.clock.now())
            connection.execute(
                """UPDATE vaults
                   SET owner_id = ?, deleted_at = ?, purge_after = ?
                   WHERE id = ?""",
                (feed_case.owner_id, now, now, root_id),
            )
        websocket.send_json({"type": "subscribe", "root_id": root_id})
        trashed = websocket.receive_text()

    assert unknown == forbidden == trashed
    assert json.loads(unknown) == {"type": "denied", "root_id": root_id}


def test_user_root_kick_revokes_one_subscription_and_keeps_the_others(
    feed_case: FeedCase,
) -> None:
    other_root = "23" * 16
    _create_root(feed_case, other_root, "Other root")
    with feed_case.client.websocket_connect(
        MUX_URL,
        subprotocols=_protocols(feed_case.owner_token),
    ) as websocket:
        websocket.receive_json()
        _subscribe(websocket, VAULT_ID)
        _subscribe(websocket, other_root)

        feed_case.app.feed_sockets.close_matching(
            "user_root", f"{feed_case.owner_id}:{VAULT_ID}"
        )
        assert websocket.receive_json() == {
            "type": "revoked",
            "root_id": VAULT_ID,
        }

        sequence = _mutate_root(feed_case, other_root, "7")
        assert websocket.receive_json() == {
            "type": "seq",
            "root_id": other_root,
            "seq": sequence,
        }


def test_session_kick_closes_the_socket(feed_case: FeedCase) -> None:
    with feed_case.client.websocket_connect(
        MUX_URL,
        subprotocols=_protocols(feed_case.owner_token),
    ) as websocket:
        websocket.receive_json()
        with ThreadPoolExecutor(max_workers=1) as executor:
            closed = executor.submit(
                feed_case.app.feed_sockets.close_matching,
                "session",
                feed_case.owner_session_id,
            )
            with pytest.raises(WebSocketDisconnect) as caught:
                websocket.receive_json()
            closed.result(timeout=2)
    assert caught.value.code == 4401


def test_user_kick_closes_the_mux_socket(
    feed_case: FeedCase,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(feed_mux, "HEARTBEAT_SECONDS", 0.01)
    with feed_case.client.websocket_connect(
        MUX_URL,
        subprotocols=_protocols(feed_case.owner_token),
    ) as websocket:
        websocket.receive_json()
        _subscribe(websocket, VAULT_ID)
        with ThreadPoolExecutor(max_workers=1) as executor:
            closed = executor.submit(
                feed_case.app.feed_sockets.close_matching,
                "user",
                feed_case.owner_id,
            )
            with pytest.raises(WebSocketDisconnect) as caught:
                websocket.receive_json()
            closed.result(timeout=2)
    assert caught.value.code == 4401


def test_malformed_frame_closes_4400(feed_case: FeedCase) -> None:
    with feed_case.client.websocket_connect(
        MUX_URL,
        subprotocols=_protocols(feed_case.owner_token),
    ) as websocket:
        websocket.receive_json()
        websocket.send_text("{")
        with pytest.raises(WebSocketDisconnect) as caught:
            websocket.receive_json()
    assert caught.value.code == 4400


@pytest.mark.parametrize("bad_type", [[], {}], ids=["list", "object"])
def test_malformed_frame_type_field_closes_4400(
    feed_case: FeedCase,
    bad_type: object,
) -> None:
    with feed_case.client.websocket_connect(
        MUX_URL,
        subprotocols=_protocols(feed_case.owner_token),
    ) as websocket:
        websocket.receive_json()
        websocket.send_json({"type": bad_type, "root_id": VAULT_ID})
        with pytest.raises(WebSocketDisconnect) as caught:
            websocket.receive_json()
    assert caught.value.code == 4400


def test_513th_subscription_is_denied(feed_case: FeedCase) -> None:
    root_ids = [f"{index + 0x1000:032x}" for index in range(513)]
    now = format_utc(feed_case.app.clock.now())
    with feed_case.app.database.connect() as connection:
        connection.executemany(
            """INSERT INTO vaults(id, owner_id, name, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?)""",
            (
                (root_id, feed_case.owner_id, f"Root {index}", now, now)
                for index, root_id in enumerate(root_ids)
            ),
        )

    with feed_case.client.websocket_connect(
        MUX_URL,
        subprotocols=_protocols(feed_case.owner_token),
    ) as websocket:
        websocket.receive_json()
        for root_id in root_ids[:512]:
            assert _subscribe(websocket, root_id)["type"] == "seq"
        assert _subscribe(websocket, root_ids[512]) == {
            "type": "denied",
            "root_id": root_ids[512],
        }
        websocket.send_json({"type": "unsubscribe", "root_id": root_ids[0]})
        assert _subscribe(websocket, root_ids[512]) == {
            "type": "seq",
            "root_id": root_ids[512],
            "seq": 0,
        }


def test_legacy_and_mux_sockets_share_the_global_cap(
    feed_case: FeedCase,
) -> None:
    sockets = FeedSockets(per_session_limit=4, global_limit=1)
    feed_case.app.feed_sockets = sockets
    feed_case.app.fastapi.state.feed_sockets = sockets

    with feed_case.client.websocket_connect(
        _legacy_url(),
        subprotocols=_legacy_protocols(feed_case.owner_token),
    ) as legacy:
        assert legacy.receive_json()["type"] == "seq"
        with feed_case.client.websocket_connect(
            MUX_URL,
            subprotocols=_protocols(feed_case.owner_token),
        ) as mux:
            with pytest.raises(WebSocketDisconnect) as caught:
                mux.receive_json()
        assert caught.value.code == 1013


def test_subscribe_racing_a_removal_yields_denied_never_seq(
    feed_case: FeedCase,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    member = _exchange(
        feed_case.client,
        feed_case.app,
        _user(feed_case.app, "24" * 16),
    )
    make_share(feed_case.app.database, VAULT_ID, member.user.id, "viewer")
    registration_started = threading.Event()
    allow_registration = threading.Event()
    original = feed_case.app.feed_sockets.begin_subscription

    def paused_registration(connection, root_id):
        registration_started.set()
        assert allow_registration.wait(2)
        return original(connection, root_id)

    monkeypatch.setattr(
        feed_case.app.feed_sockets,
        "begin_subscription",
        paused_registration,
    )
    with feed_case.client.websocket_connect(
        MUX_URL,
        subprotocols=_protocols(member.access_token),
    ) as websocket:
        websocket.receive_json()
        websocket.send_json({"type": "subscribe", "root_id": VAULT_ID})
        assert registration_started.wait(2)
        try:
            with feed_case.app.database.connect() as connection:
                connection.execute(
                    """UPDATE vault_shares SET status = 'removed'
                       WHERE vault_id = ? AND user_id = ?""",
                    (VAULT_ID, member.user.id),
                )
            feed_case.app.feed_sockets.close_matching(
                "user_root", f"{member.user.id}:{VAULT_ID}"
            )
        finally:
            allow_registration.set()

        assert websocket.receive_json() == {
            "type": "denied",
            "root_id": VAULT_ID,
        }


def test_account_frame_on_a_placement_change(feed_case: FeedCase) -> None:
    with feed_case.client.websocket_connect(
        MUX_URL,
        subprotocols=_protocols(feed_case.owner_token),
    ) as websocket:
        initial = websocket.receive_json()
        response = feed_case.client.put(
            f"/v2/placements/{VAULT_ID}",
            headers={
                **_auth(feed_case.owner_token),
                "X-Akashic-Client-Revision": "6",
            },
            json={"path": "Placed"},
        )
        assert response.status_code == 204, response.text
        assert websocket.receive_json() == {
            "type": "account",
            "seq": initial["seq"] + 1,
        }


def test_subscription_uses_client_revision_subprotocol_and_never_selects_it(
    feed_case: FeedCase,
) -> None:
    file_root = "25" * 16
    feed_case.app.root_service.create_root(
        feed_case.owner_id,
        feed_case.owner_session_id,
        root_id=file_root,
        name="file.md",
        kind="file",
    )
    with feed_case.client.websocket_connect(
        MUX_URL,
        subprotocols=_protocols(feed_case.owner_token, revision=False),
    ) as legacy:
        assert legacy.accepted_subprotocol == MUX_PROTOCOL
        legacy.receive_json()
        assert _subscribe(legacy, file_root) == {
            "type": "denied",
            "root_id": file_root,
        }

    with feed_case.client.websocket_connect(
        MUX_URL,
        subprotocols=_protocols(feed_case.owner_token),
    ) as current:
        assert current.accepted_subprotocol == MUX_PROTOCOL
        current.receive_json()
        assert _subscribe(current, file_root)["type"] == "seq"
