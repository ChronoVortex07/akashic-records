from __future__ import annotations

from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

import knowledge_api.sync.shares as shares_module
from knowledge_api.accounts.models import UserStatus
from knowledge_api.app import create_app
from knowledge_api.db import Database
from knowledge_api.sync.models import TreeOp
from knowledge_api.sync.sync_client import SyncUnavailable, UnixSyncClient
from tests.conftest import legacy_companion_links, make_share
from tests.test_accounts import insert_user
from tests.test_api_sync import FakeSyncClient, _sync_settings
from tests.test_api_v2 import _auth, _error, _exchange
from tests.test_sync_nesting import nest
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
    _accept_friend_invite(app, pairs[OWNER].device_session_id, VAULT)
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
    assert changed.json() == {"user_id": FRIEND, "display_name": "Friend", "role": "manager", "email": "friend@example.com", "inherited": False, "inherited_role": None}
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


def _notes(app, session, root, *ids):
    results = app.tree_service.apply_ops(OWNER, session, root, [
        TreeOp(node, "create", node, name=f"{node}.md", kind="note") for node in ids
    ])
    assert all(result.status == "ok" for result in results)


def _leave_state(app):
    with app.database.connect() as conn:
        return {
            table: list(map(tuple, conn.execute(f"SELECT * FROM {table} ORDER BY rowid")))
            for table in (
                "vault_shares", "audit_events", "account_feed_events", "account_feed_state", "kick_outbox",
                "vaults", "nodes", "companions", "companion_coverage",
            )
        }


def _accept_friend_invite(app, session, root, role="manager", files=()):
    app.share_service.invite(OWNER, session, root, "friend@example.com", role, files)
    offer, = [i for i in app.share_service.my_invitations(FRIEND) if i.vault_id == root]
    app.share_service.accept(FRIEND, session, offer.id)


@pytest.mark.parametrize("source", ["group", "grant", "active-invite", "promotion", "direct-viewer", "direct-editor"])
def test_companion_manager_cannot_reshare_even_with_an_explicit_role(share_api, source):
    app, client, _, pairs = share_api
    session = pairs[OWNER].device_session_id
    headers = {**_auth(pairs[FRIEND].access_token), "X-Akashic-Client-Revision": "7"}
    note, image, direct = ("11" * 16, "12" * 16, "13" * 16)
    for root, name in ((note, "A.md"), (image, "I.png"), (direct, "D.png")):
        app.root_service.create_root(OWNER, session, root_id=root, name=name, kind="file")
    _accept_friend_invite(app, session, direct)
    if source.startswith("direct-"):
        _accept_friend_invite(app, session, image, source.removeprefix("direct-"))
    _accept_friend_invite(app, session, note, files=[] if source in ("grant", "active-invite") else [image])
    if source == "grant":
        app.share_service.grant_companions(OWNER, session, note, [image])
    elif source == "active-invite":
        app.share_service.invite(OWNER, session, note, "friend@example.com", "manager", [image])
    elif source == "promotion":
        app.share_service.set_role(OWNER, session, image, FRIEND, "viewer")
        app.share_service.set_role(OWNER, session, image, FRIEND, "manager")
    make_share(app.database, image, OTHER, "viewer")
    assert {r.id: r.role for r in app.root_service.list_roots(FRIEND, 7)} == {
        note: "manager", image: "manager", direct: "manager",
    }
    before = _leave_state(app)
    invite = {"email": "new@example.com", "role": "viewer"}
    for method, path, body in [
        ("POST", f"vaults/{image}/invitations", invite),
        ("POST", f"vaults/{note}/invitations", {**invite, "with_roots": [direct, image]}),
        ("POST", f"roots/{note}/companions", {"root_ids": [direct, image]}),
        ("POST", f"roots/{image}/companions", {"root_ids": [direct]}),
        ("PUT", f"vaults/{image}/people/{OTHER}", {"role": "manager"}),
        ("PUT", f"vaults/{image}/people/{FRIEND}", {"role": "manager"}),
    ]:
        _error(client.request(method, f"/v2/{path}", headers=headers, json=body), 404, "not_found")
        assert _leave_state(app) == before

    # The accepted lead and a standalone file still support all three operations.
    assert client.post(f"/v2/roots/{note}/companions", headers=headers, json={"root_ids": [direct]}).status_code == 204
    assert client.post(f"/v2/vaults/{note}/invitations", headers=headers,
                       json={**invite, "with_roots": [direct]}).status_code == 202
    assert client.post(f"/v2/vaults/{direct}/invitations", headers=headers,
                       json={"email": "other@example.com", "role": "viewer"}).status_code == 202
    offer, = app.share_service.my_invitations(OTHER)
    app.share_service.accept(OTHER, session, offer.id)
    assert client.put(f"/v2/vaults/{direct}/people/{OTHER}", headers=headers, json={"role": "editor"}).status_code == 200


@pytest.mark.parametrize("source", ["coverage", "inheritance", "standalone-collision"])
def test_direct_viewer_cannot_make_effective_manager_permanent(share_api, source):
    app, client, _, pairs = share_api
    session = pairs[OWNER].device_session_id
    headers = {**_auth(pairs[FRIEND].access_token), "X-Akashic-Client-Revision": "7"}
    image = "12" * 16
    app.root_service.create_root(OWNER, session, root_id=image, name="I.png", kind="file")
    if source == "standalone-collision":
        app.share_service.invite(OWNER, session, image, "friend@example.com", "viewer")
        direct, = app.share_service.my_invitations(FRIEND)
        _accept_friend_invite(app, session, VAULT, "viewer")
        app.share_service.grant_companions(OWNER, session, VAULT, [image])
        app.share_service.set_role(OWNER, session, image, FRIEND, "manager")
        app.share_service.accept(FRIEND, session, direct.id)
    else:
        _accept_friend_invite(app, session, image, "viewer")
        if source == "inheritance":
            with app.database.connect() as conn:
                conn.execute("UPDATE vaults SET parent_root_id = ? WHERE id = ?", (VAULT, image))
        _accept_friend_invite(app, session, VAULT, files=[image] if source == "coverage" else [])
    assert {r.id: r.role for r in app.root_service.list_roots(FRIEND, 7)}[image] == "manager"
    path = f"/v2/vaults/{image}"
    body = {"email": "other@example.com", "role": "viewer"}
    before = _leave_state(app)
    _error(client.put(f"{path}/people/{FRIEND}", headers=headers, json={"role": "manager"}), 404, "not_found")
    _error(client.post(f"{path}/invitations", headers=headers, json=body), 404, "not_found")
    assert _leave_state(app) == before
    assert app.share_service.my_invitations(OTHER) == []
    app.share_service.remove(OWNER, session, VAULT, FRIEND)
    assert {r.id: r.role for r in app.root_service.list_roots(FRIEND, 7)} == {image: "viewer"}
    app.share_service.set_role(OWNER, session, image, FRIEND, "manager")
    assert client.post(f"{path}/invitations", headers=headers, json=body).status_code == 202


def test_resharing_requires_acceptance_even_after_a_raise_over_inheritance(share_api):
    app, client, _, pairs = share_api
    session = pairs[OWNER].device_session_id
    headers = {**_auth(pairs[FRIEND].access_token), "X-Akashic-Client-Revision": "7"}
    image = "12" * 16
    app.root_service.create_root(OWNER, session, root_id=image, name="I.png", kind="file")
    with app.database.connect() as conn:
        conn.execute("UPDATE vaults SET parent_root_id = ? WHERE id = ?", (VAULT, image))
    _accept_friend_invite(app, session, VAULT)
    body = {"email": "other@example.com", "role": "editor"}
    _error(client.post(f"/v2/vaults/{image}/invitations", headers=headers, json=body), 404, "not_found")
    app.share_service.set_role(OWNER, session, VAULT, FRIEND, "viewer")
    app.share_service.set_role(OWNER, session, image, FRIEND, "manager")
    _error(client.post(f"/v2/vaults/{image}/invitations", headers=headers, json=body), 404, "not_found")


def test_direct_acceptance_follows_the_survivor_but_not_a_regrant(share_api):
    app, client, _, pairs = share_api
    session = pairs[OWNER].device_session_id
    headers = {**_auth(pairs[FRIEND].access_token), "X-Akashic-Client-Revision": "7"}
    image = "12" * 16
    app.root_service.create_root(OWNER, session, root_id=image, name="I.png", kind="file")
    app.share_service.invite(OWNER, session, image, "friend@example.com", "manager")
    direct, = app.share_service.my_invitations(FRIEND)
    _accept_friend_invite(app, session, VAULT)
    app.share_service.grant_companions(OWNER, session, VAULT, [image])
    path = f"/v2/vaults/{image}/invitations"
    body = {"email": "other@example.com", "role": "viewer"}
    _error(client.post(path, headers=headers, json=body), 404, "not_found")
    app.share_service.accept(FRIEND, session, direct.id)
    assert client.post(path, headers=headers, json=body).status_code == 202
    app.share_service.remove(OWNER, session, image, FRIEND)
    app.share_service.grant_companions(OWNER, session, VAULT, [image])
    _error(client.post(path, headers=headers, json={**body, "email": "new@example.com"}), 404, "not_found")


def test_explicit_editor_promotion_caps_stale_manager_coverage(share_api):
    app, client, _, pairs = share_api
    session = pairs[OWNER].device_session_id
    headers = {**_auth(pairs[FRIEND].access_token), "X-Akashic-Client-Revision": "7"}
    a, b, c, image = (f"{n:02x}" * 16 for n in range(17, 21))
    for root, name in ((a, "A.md"), (b, "B.md"), (c, "C.md"), (image, "I.png")):
        app.root_service.create_root(OWNER, session, root_id=root, name=name, kind="file")

    def assert_image(role):
        assert {r.id: r.role for r in app.root_service.list_roots(FRIEND, 7)}[image] == role
        response = client.post(f"/v2/vaults/{image}/invitations", headers=headers,
                               json={"email": "other@example.com", "role": "viewer"})
        _error(response, 404, "not_found")
        assert app.share_service.my_invitations(OTHER) == []

    _accept_friend_invite(app, session, a, "manager", [image])
    _accept_friend_invite(app, session, b, "viewer", [image])
    app.share_service.set_role(OWNER, session, a, FRIEND, "viewer")
    app.share_service.remove(OWNER, session, b, FRIEND)
    assert_image("viewer")
    app.share_service.set_role(OWNER, session, a, FRIEND, "manager")
    app.share_service.set_role(OWNER, session, image, FRIEND, "editor")
    assert_image("editor")
    _accept_friend_invite(app, session, c, "manager", [image])
    assert_image("manager")
    app.share_service.remove(OWNER, session, c, FRIEND)
    assert_image("editor")
    app.share_service.remove(OWNER, session, a, FRIEND)
    assert not app.root_service.list_roots(FRIEND, 7)
    assert not app.root_service.list_roots(OTHER, 7)


@pytest.mark.parametrize("route", ["companions", "invitations"])
def test_file_companion_cannot_lead_another_grant(share_api, route):
    app, client, _, pairs = share_api
    session = pairs[OWNER].device_session_id
    headers = {**_auth(pairs[OWNER].access_token), "X-Akashic-Client-Revision": "7"}
    note, image, attachment = ("11" * 16, "12" * 16, "13" * 16)
    for root, name in ((note, "A.md"), (image, "I.png"), (attachment, "J.png")):
        app.root_service.create_root(OWNER, session, root_id=root, name=name, kind="file")
    for lead, files in ((note, [attachment]), (image, [])):
        app.share_service.invite(OWNER, session, lead, "friend@example.com", "viewer", files)
        invitation, = app.share_service.my_invitations(FRIEND)
        app.share_service.accept(FRIEND, session, invitation.id)
    app.share_service.set_role(OWNER, session, note, FRIEND, "manager")
    response = client.post(f"/v2/roots/{note}/companions", headers=headers, json={"root_ids": [image]})
    assert response.status_code == 204
    before = _leave_state(app)
    assert {r.id: r.role for r in app.root_service.list_roots(FRIEND, 7)} == {
        note: "manager", image: "manager", attachment: "viewer",
    }

    if route == "companions":
        result = client.post(f"/v2/roots/{image}/companions", headers=headers, json={"root_ids": [attachment]})
    else:
        result = client.post(
            f"/v2/vaults/{image}/invitations", headers=headers,
            json={"email": "friend@example.com", "role": "manager", "with_roots": [attachment]},
        )
    _error(result, 404, "not_found")
    assert _leave_state(app) == before
    # Sharing the image on its own remains valid.
    app.share_service.invite(OWNER, session, image, "other@example.com", "viewer")
    direct, = app.share_service.my_invitations(OTHER)
    assert direct.vault_id == image and direct.companions == []
    app.share_service.leave(FRIEND, session, note)
    assert {r.id: r.role for r in app.root_service.list_roots(FRIEND, 7)} == {image: "viewer"}


def test_leave_flushes_live_nested_notes_before_membership_and_kicks(share_api):
    app, client, _, pairs = share_api
    session = pairs[OWNER].device_session_id
    nested, unrelated = "11" * 16, "12" * 16
    root_note, nested_note, tombstone, mount, attachment, other = (f"{n:02x}" * 16 for n in range(32, 38))
    for root in (nested, unrelated):
        app.root_service.create_root(OWNER, session, root_id=root, name=f"{root}.md", kind="file")
    _notes(app, session, VAULT, tombstone, mount, root_note)
    _notes(app, session, nested, nested_note)
    _notes(app, session, unrelated, other)
    results = app.tree_service.apply_ops(OWNER, session, VAULT, [
        TreeOp(attachment, "create", attachment, name="image.png", kind="file"),
        TreeOp("30" * 16, "delete", tombstone),
    ])
    assert [r.status for r in results] == ["ok", "ok"]
    with app.database.connect() as conn:
        nest(conn, VAULT, nested, mount)
    share = make_share(app.database, VAULT, FRIEND, "editor")
    before = _leave_state(app)

    def during_store(flushed_ids, timeout):
        assert set(flushed_ids) == {root_note, nested_note}
        assert 0 < timeout <= 3.0
        # DocumentService.store needs its own writer while the request waits.
        with app.database.connect() as conn:
            conn.execute("PRAGMA busy_timeout=0")
            conn.execute("BEGIN IMMEDIATE")
            assert conn.execute("SELECT status FROM vault_shares WHERE id = ?", (share,)).fetchone()[0] == "active"
        assert _leave_state(app) == before

    app.sync_client.on_flush_dirty = during_store
    response = client.post(f"/v2/vaults/{VAULT}/leave", headers=_auth(pairs[FRIEND].access_token))
    assert response.status_code == 204
    assert response.content == b""
    (flushed_ids, _), = app.sync_client.flush_dirty_calls
    assert flushed_ids == (root_note, nested_note)
    assert app.sync_client.flush_calls == []
    with app.database.connect() as conn:
        membership_status = conn.execute("SELECT status FROM vault_shares WHERE id = ?", (share,)).fetchone()[0]
        assert membership_status == "left"
        assert {r[0] for r in conn.execute("SELECT target_id FROM kick_outbox WHERE kind = 'user_root'")} == {
            f"{FRIEND}:{VAULT}", f"{FRIEND}:{nested}",
        }


@pytest.mark.parametrize("change_during_flush", [False, True])
def test_leave_flushes_a_downgraded_companion_and_rechecks_its_role(share_api, change_during_flush):
    app, client, _, pairs = share_api
    session = pairs[OWNER].device_session_id
    second, companion, note = "11" * 16, "12" * 16, "20" * 16
    for root in (second, companion):
        app.root_service.create_root(OWNER, session, root_id=root, name=f"{root}.md", kind="file")
    _notes(app, session, companion, note)
    for root, role in ((VAULT, "manager"), (second, "viewer")):
        make_share(app.database, root, FRIEND, role)
        app.share_service.grant_companions(OWNER, session, root, [companion])

    def change_selection(ids, timeout):
        # Same two membership ids and note scope, different surviving contribution.
        app.share_service.set_role(OWNER, session, second, FRIEND, "editor")
        app.share_service.grant_companions(OWNER, session, second, [companion])

    if change_during_flush:
        app.sync_client.on_flush_dirty = change_selection
    response = client.post(f"/v2/vaults/{VAULT}/leave", headers=_auth(pairs[FRIEND].access_token))

    assert [ids for ids, _ in app.sync_client.flush_dirty_calls] == [(note,)]
    roles = {r.id: r.role for r in app.root_service.list_roots(FRIEND, 7)}
    if change_during_flush:
        _error(response, 503, "sync_unavailable")
        assert roles == {VAULT: "manager", second: "editor", companion: "manager"}
    else:
        assert response.status_code == 204
        assert roles == {second: "viewer", companion: "viewer"}


@pytest.mark.parametrize("failure", ["unavailable", "timeout", "malformed"])
def test_leave_store_failure_keeps_membership_and_all_companions(share_api, monkeypatch, tmp_path, failure):
    app, client, _, pairs = share_api
    session = pairs[OWNER].device_session_id
    companion, second = "11" * 16, "12" * 16
    notes = ("20" * 16, "21" * 16, "22" * 16)
    make_share(app.database, VAULT, FRIEND, "editor")
    for root in (companion, second):
        app.root_service.create_root(OWNER, session, root_id=root, name=f"{root}.md", kind="file")
    for root, note in zip((VAULT, companion, second), notes):
        _notes(app, session, root, note)
    app.share_service.grant_companions(OWNER, session, VAULT, [companion])
    with legacy_companion_links():
        app.share_service.grant_companions(OWNER, session, companion, [second])
    before = _leave_state(app)
    assert len(before["vault_shares"]) == 3
    published = []
    monkeypatch.setattr(app.feed_notifier, "publish_account", lambda *args: published.append(args))
    if failure == "unavailable":
        app.sync_client.flush_dirty_failure = SyncUnavailable()
    else:
        unix = UnixSyncClient(tmp_path / "sync.sock", b"x" * 32)

        def post(path, **kwargs):
            if failure == "timeout":
                raise TimeoutError()
            return SimpleNamespace(status_code=200, raise_for_status=lambda: None, json=lambda: {"stored": False})

        monkeypatch.setattr(unix._client, "post", post)
        app.sync_client.on_flush_dirty = lambda ids, timeout: unix.flush_dirty(ids, timeout=timeout)

    response = client.post(f"/v2/vaults/{VAULT}/leave", headers=_auth(pairs[FRIEND].access_token))
    error = _error(response, 503, "sync_unavailable")
    assert error["message"] == "Sync service is temporarily unavailable"
    assert [ids for ids, _ in app.sync_client.flush_dirty_calls] == [notes]
    after = _leave_state(app)
    assert after == before
    assert published == []


@pytest.mark.parametrize("change", ["regrant", "nested_note", "nested_root", "companion_regrant", "lost_access"])
def test_leave_rechecks_membership_after_the_store_callback(share_api, change):
    app, client, _, pairs = share_api
    session = pairs[OWNER].device_session_id
    nested, companion = "11" * 16, "12" * 16
    app.root_service.create_root(OWNER, session, root_id=nested, name="Nested", kind="folder")
    app.root_service.create_root(OWNER, session, root_id=companion, name="File.md", kind="file")
    _notes(app, session, VAULT, "20" * 16)
    with app.database.connect() as conn:
        conn.execute("UPDATE vaults SET parent_root_id = ? WHERE id = ?", (VAULT, nested))
    lead = make_share(app.database, VAULT, FRIEND, "editor")
    if change == "companion_regrant":
        app.share_service.grant_companions(OWNER, session, VAULT, [companion])
    changed_state = None

    def race(ids, timeout):
        nonlocal changed_state
        if change == "nested_note":
            _notes(app, session, nested, "21" * 16)
        elif change == "nested_root":
            with app.database.connect() as conn:
                conn.execute("UPDATE vaults SET parent_root_id = ? WHERE id = ?", (VAULT, companion))
        else:
            target = companion if change == "companion_regrant" else VAULT
            with app.database.connect() as conn:
                conn.execute("UPDATE vault_shares SET status = 'removed' WHERE vault_id = ?", (target,))
            if change == "regrant":
                assert make_share(app.database, VAULT, FRIEND, "editor") != lead
            elif change == "companion_regrant":
                app.share_service.grant_companions(OWNER, session, VAULT, [companion])
        changed_state = _leave_state(app)

    app.sync_client.on_flush_dirty = race
    response = client.post(f"/v2/vaults/{VAULT}/leave", headers=_auth(pairs[FRIEND].access_token))
    if change == "lost_access":
        _error(response, 404, "not_found")
    else:
        _error(response, 503, "sync_unavailable")
    assert _leave_state(app) == changed_state


@pytest.mark.parametrize("actor", [OWNER, OTHER], ids=["owner", "manager"])
def test_remove_owner_and_inherited_leave_do_not_flush(share_api, actor):
    app, client, _, pairs = share_api
    session = pairs[OWNER].device_session_id
    nested = "11" * 16
    app.root_service.create_root(OWNER, session, root_id=nested, name="Nested", kind="folder")
    _notes(app, session, nested, "20" * 16)
    with app.database.connect() as conn:
        conn.execute("UPDATE vaults SET parent_root_id = ? WHERE id = ?", (VAULT, nested))
    make_share(app.database, VAULT, FRIEND, "editor")
    for user in (OWNER, OTHER):
        _error(client.post(f"/v2/vaults/{VAULT}/leave", headers=_auth(pairs[user].access_token)), 404, "not_found")
    friend = _auth(pairs[FRIEND].access_token)
    _error(client.post(f"/v2/vaults/{nested}/leave", headers=friend), 409, "role_inherited")
    if actor == OTHER:
        make_share(app.database, VAULT, OTHER, "manager")
    response = client.delete(f"/v2/vaults/{VAULT}/people/{FRIEND}", headers=_auth(pairs[actor].access_token))
    assert response.status_code == 204
    make_share(app.database, nested, FRIEND, "viewer")
    with app.database.connect() as conn:
        conn.execute("UPDATE nodes SET deleted_at = created_at WHERE vault_id = ?", (nested,))
    assert client.post(f"/v2/vaults/{nested}/leave", headers=friend).status_code == 204
    assert app.sync_client.flush_dirty_calls == []


@pytest.mark.parametrize("outcome", ["stored", "batch_failure", "final_failure", "deadline", "late_reply"])
def test_leave_rechecks_earlier_batches_with_one_total_deadline(share_api, monkeypatch, outcome):
    app, client, _, pairs = share_api
    ids = tuple(f"{n:032x}" for n in range(1, 1026))
    _notes(app, pairs[OWNER].device_session_id, VAULT, *reversed(ids))
    make_share(app.database, VAULT, FRIEND, "editor")
    before = _leave_state(app)
    elapsed = 0.0
    monkeypatch.setattr(shares_module, "monotonic", lambda: elapsed)
    dirty = set(ids)

    def store(batch, timeout):
        nonlocal elapsed
        assert timeout == 3.0 - elapsed > 0
        elapsed += 0.75
        call = len(app.sync_client.flush_dirty_calls)
        if call == 2:
            dirty.add(ids[0])  # A new deletion on the relay while storing the later batch.
            if outcome == "batch_failure":
                raise SyncUnavailable()
            if outcome == "deadline":
                elapsed = 3.0
        if call == 3:
            if outcome == "final_failure" and ids[0] in batch:
                raise SyncUnavailable()
            if outcome == "late_reply":
                elapsed = 3.0
        dirty.difference_update(batch)

    app.sync_client.on_flush_dirty = store
    response = client.post(f"/v2/vaults/{VAULT}/leave", headers=_auth(pairs[FRIEND].access_token))
    if outcome == "stored":
        assert response.status_code == 204
        assert not dirty
    else:
        _error(response, 503, "sync_unavailable")
        assert _leave_state(app) == before
    batches = [ids[:1024], ids[1024:]]
    if outcome not in ("batch_failure", "deadline"):
        batches.append(ids)
    assert [batch for batch, _ in app.sync_client.flush_dirty_calls] == batches


def test_leave_rolls_back_if_the_deadline_expires_before_commit(share_api, monkeypatch):
    app, client, _, pairs = share_api
    _notes(app, pairs[OWNER].device_session_id, VAULT, "20" * 16)
    make_share(app.database, VAULT, FRIEND, "editor")
    before = _leave_state(app)
    elapsed = 0.0
    monkeypatch.setattr(shares_module, "monotonic", lambda: elapsed)
    apply = shares_module.apply_access_change

    def slow_change(*args):
        nonlocal elapsed
        notifications = apply(*args)
        elapsed = 3.0
        return notifications

    monkeypatch.setattr(shares_module, "apply_access_change", slow_change)
    response = client.post(f"/v2/vaults/{VAULT}/leave", headers=_auth(pairs[FRIEND].access_token))
    _error(response, 503, "sync_unavailable")
    assert _leave_state(app) == before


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
