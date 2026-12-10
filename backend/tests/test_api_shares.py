from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from knowledge_api.accounts.models import UserStatus
from knowledge_api.app import create_app
from knowledge_api.db import Database
from tests.conftest import make_share
from tests.test_accounts import insert_user
from tests.test_api_sync import FakeSyncClient, _sync_settings
from tests.test_api_v2 import _auth, _error, _exchange
from tests.test_sync_shares import FRIEND, OTHER, OWNER, VAULT


@pytest.fixture
def share_api(settings, tmp_path, clock, mailer):
    configured = _sync_settings(settings, tmp_path)
    Database(configured.data_dir / "akashic.db").migrate()
    app = create_app(configured, clock=clock, mailer=mailer, sync_client=FakeSyncClient())
    with TestClient(app, raise_server_exceptions=False) as client:
        users = {}
        pairs = {}
        for user_id, name in ((OWNER, "Owner"), (FRIEND, "Friend"), (OTHER, "Other")):
            users[user_id] = insert_user(app.database, clock, user_id, email=f"{name.lower()}@example.com", display_name=name)
            pairs[user_id] = _exchange(client, app, users[user_id])
        app.tree_service.create_vault(OWNER, pairs[OWNER].device_session_id, VAULT, "Personal")
        yield app, client, users, pairs


def test_invite_response_is_identical_for_every_recipient(share_api, clock):
    app, client, users, pairs = share_api
    app.share_service.invite(OWNER, pairs[OWNER].device_session_id, VAULT, "expired@example.com", "viewer")
    clock.advance(30 * 86400 + 1)
    owner = _auth(_exchange(client, app, users[OWNER]).access_token)
    app.share_service.invite(OWNER, pairs[OWNER].device_session_id, VAULT, "waiting@example.com", "viewer")
    insert_user(app.database, clock, "04" * 16, email="pending@example.com", status=UserStatus.PENDING)
    insert_user(app.database, clock, "05" * 16, email="suspended@example.com", status=UserStatus.SUSPENDED)
    make_share(app.database, VAULT, OTHER, "viewer")
    responses = [client.post(
        f"/v2/vaults/{VAULT}/invitations", headers=owner,
        json={"email": email, "role": "editor"},
    ) for email in ("unknown@example.com", "pending@example.com", "suspended@example.com", "friend@example.com",
                   "other@example.com", "owner@example.com", "waiting@example.com", "expired@example.com")]
    assert [(r.status_code, r.content) for r in responses] == [(202, b"{}")] * 8


def test_accept_makes_vault_listed_with_include_shared(share_api):
    _, client, _, pairs = share_api
    owner = _auth(pairs[OWNER].access_token)
    friend = _auth(pairs[FRIEND].access_token)
    response = client.post(f"/v2/vaults/{VAULT}/invitations", headers=owner, json={"email": "Friend@example.com", "role": "editor"})
    assert response.status_code == 202
    invitations = client.get("/v2/invitations", headers=friend).json()["invitations"]
    assert len(invitations) == 1
    assert invitations[0]["from_name"] == "Owner"
    assert client.get("/v2/vaults?include=shared", headers=friend).json() == {"vaults": []}
    accepted = client.post(f"/v2/invitations/{invitations[0]['id']}/accept", headers=friend)
    expected = {"id": VAULT, "name": "Personal", "role": "editor", "owner_name": "Owner"}
    assert accepted.status_code == 200
    assert accepted.json() == {"vault": expected}
    assert client.get("/v2/vaults?include=shared", headers=friend).json() == {"vaults": [expected]}
    assert client.get("/v2/invitations", headers=friend).json() == {"invitations": []}


def test_listing_without_include_is_unchanged(share_api):
    app, client, _, pairs = share_api
    friend = _auth(pairs[FRIEND].access_token)
    app.tree_service.create_vault(FRIEND, pairs[FRIEND].device_session_id, "11" * 16, "Mine")
    before = client.get("/v2/vaults", headers=friend).content
    make_share(app.database, VAULT, FRIEND, "viewer")
    assert client.get("/v2/vaults", headers=friend).content == before
    assert client.get("/v2/vaults", headers=friend).json()["vaults"][0]["owner_name"] == "Friend"
    assert len(client.get("/v2/vaults?include=shared", headers=friend).json()["vaults"]) == 2


def test_invite_rate_limit_20_per_hour(share_api, clock):
    app, client, users, pairs = share_api
    second = _exchange(client, app, users[OWNER])
    def request(token, vault=VAULT):
        return client.post(f"/v2/vaults/{vault}/invitations", headers=_auth(token), json={"email": "new@example.com", "role": "viewer"})
    for number in range(20):
        assert request(pairs[OWNER].access_token if number % 2 else second.access_token).status_code == 202
    limited = request(second.access_token)
    _error(limited, 429, "rate_limited")
    assert limited.headers["retry-after"] == "3600"
    make_share(app.database, VAULT, FRIEND, "manager")
    assert request(pairs[FRIEND].access_token).status_code == 202
    # Mint a fresh session after moving the clock (access tokens are shorter lived).
    clock.advance(3600)
    fresh = _exchange(client, app, users[OWNER])
    assert request(fresh.access_token).status_code == 202


def test_people_role_remove_leave_withdraw_and_decline_routes(share_api):
    app, client, _, pairs = share_api
    owner = _auth(pairs[OWNER].access_token)
    friend = _auth(pairs[FRIEND].access_token)
    make_share(app.database, VAULT, FRIEND, "editor")
    people = client.get(f"/v2/vaults/{VAULT}/people", headers=friend)
    assert people.status_code == 200
    assert people.json()["invitations"] is None
    assert all(p["email"] is None for p in people.json()["people"])
    changed = client.put(f"/v2/vaults/{VAULT}/people/{FRIEND}", headers=owner, json={"role": "manager"})
    assert changed.status_code == 200
    assert changed.json() == {"user_id": FRIEND, "display_name": "Friend", "role": "manager", "email": "friend@example.com", "inherited": False}
    assert client.post(f"/v2/vaults/{VAULT}/leave", headers=friend).status_code == 204
    make_share(app.database, VAULT, FRIEND, "editor")
    removed = client.delete(f"/v2/vaults/{VAULT}/people/{FRIEND}", headers=owner)
    assert (removed.status_code, removed.content) == (204, b"")
    for action in ("decline", "withdraw"):
        assert client.post(f"/v2/vaults/{VAULT}/invitations", headers=owner, json={"email": "friend@example.com", "role": "viewer"}).status_code == 202
        invitation_id = client.get("/v2/invitations", headers=friend).json()["invitations"][0]["id"]
        if action == "decline":
            result = client.post(f"/v2/invitations/{invitation_id}/decline", headers=friend)
        else:
            result = client.delete(f"/v2/vaults/{VAULT}/invitations/{invitation_id}", headers=owner)
        assert (result.status_code, result.content) == (204, b"")


ROUTES = [
    ("GET", f"/v2/vaults/{VAULT}/people", None),
    ("POST", f"/v2/vaults/{VAULT}/invitations", {"email": "other@example.com", "role": "viewer"}),
    ("DELETE", f"/v2/vaults/{VAULT}/invitations/{'30' * 16}", None),
    ("PUT", f"/v2/vaults/{VAULT}/people/{FRIEND}", {"role": "viewer"}),
    ("DELETE", f"/v2/vaults/{VAULT}/people/{FRIEND}", None),
    ("POST", f"/v2/vaults/{VAULT}/leave", None),
    ("GET", "/v2/invitations", None),
    ("POST", f"/v2/invitations/{'30' * 16}/accept", None),
    ("POST", f"/v2/invitations/{'30' * 16}/decline", None),
]


@pytest.mark.parametrize("method,path,body", ROUTES)
def test_sharing_routes_require_device_session_before_validation(share_api, method, path, body):
    _, client, _, _ = share_api
    _error(client.request(method, path, content=b"{broken", headers={"content-type": "application/json"}), 401, "auth_missing")


@pytest.mark.parametrize("method,path,body", [r for r in ROUTES if r[1] != "/v2/invitations"])
def test_inaccessible_equals_nonexistent(share_api, method, path, body):
    _, client, _, pairs = share_api
    headers = _auth(pairs[OTHER].access_token)
    inaccessible = client.request(method, path, json=body, headers=headers)
    missing = client.request(method, path.replace(VAULT, "ff" * 16).replace("30" * 16, "ff" * 16), json=body, headers=headers)
    left = _error(inaccessible, 404, "not_found")
    right = _error(missing, 404, "not_found")
    left.pop("request_id")
    right.pop("request_id")
    assert left == right


@pytest.mark.parametrize("body", [
    {"email": "no-email", "role": "viewer"},
    {"email": "friend@example.com", "role": "owner"},
    {"email": "friend@example.com", "role": "viewer", "extra": True},
])
def test_invitation_validation_does_not_echo_inputs(share_api, body):
    _, client, _, pairs = share_api
    response = client.post(f"/v2/vaults/{VAULT}/invitations", headers=_auth(pairs[OWNER].access_token), json=body)
    _error(response, 422, "validation_failed")
    assert body["email"] not in response.text
