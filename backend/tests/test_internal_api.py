from __future__ import annotations

import base64
import stat
from dataclasses import replace
from pathlib import Path
from typing import Any

import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from fastapi import Depends
from fastapi.testclient import TestClient
from pycrdt import Doc, Text

from knowledge_api import cli
from knowledge_api.__main__ import _bind_unix_socket, build_servers
from knowledge_api.app import create_app
from knowledge_api.clock import format_utc
from knowledge_api.config import ConfigError, Settings
from knowledge_api.db import Database
from knowledge_api.guards import internal_service
from knowledge_api.internal_api import build_internal_app
from knowledge_api.middleware import SyncObservationMiddleware
from knowledge_api.sync.blobs import LocalBlobStore
from knowledge_api.sync.documents import DocumentService
from knowledge_api.sync.feed_notify import FeedNotifier
from knowledge_api.sync.passes import PassIssuer, PassService, load_pass_keys
from tests.conftest import FakeClock


def test_restore_commit_serializes_membership_change(internal_app, database, clock, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Event
    import knowledge_api.sync.documents as document_module
    from knowledge_api.sync.documents import Editor
    from tests.conftest import make_share
    from tests.test_sync_documents import _insert_user

    user_id = "02" * 16
    _insert_user(database, clock, user_id, "editor@example.com", "Editor", role="member")
    share = make_share(database, VAULT_ID, user_id, "editor")
    with database.connect() as conn:
        conn.execute("UPDATE device_sessions SET user_id = ? WHERE id = ?", (user_id, SESSION_ID))
    checked, release, changing, changed = Event(), Event(), Event(), Event()
    original = document_module.require_write_session

    def pause_after_check(*args):
        original(*args)
        checked.set()
        assert release.wait(3)

    def remove():
        changing.set()
        with database.connect() as conn:
            conn.execute("DELETE FROM vault_shares WHERE id = ?", (share,))
        changed.set()

    monkeypatch.setattr(document_module, "require_write_session", pause_after_check)
    candidate = Doc()
    candidate.get("content", type=Text).insert(0, "restored")
    with ThreadPoolExecutor(max_workers=2) as pool:
        restoring = pool.submit(internal_app.state.documents.store, NOTE_ID, bytes(candidate.get_update()), [],
                                restore=Editor(user_id, SESSION_ID))
        assert checked.wait(3)
        removing = pool.submit(remove)
        assert changing.wait(3)
        try:
            assert not changed.wait(0.2), "membership committed between authorization and replacement"
        finally:
            release.set()
        assert restoring.result(timeout=3)
        removing.result(timeout=3)
    assert changed.is_set()
    assert internal_app.state.documents.current_text(NOTE_ID) == "restored"


def test_awareness_name_uses_current_people_list(internal_app, database, clock):
    from tests.conftest import make_share
    from tests.test_sync_documents import _insert_user

    user_id = "02" * 16
    _insert_user(database, clock, user_id, "editor@example.com", "Verified collaborator", role="member")
    passes = internal_app.state.pass_service
    # R23: an owner-only roster has no people-list label; the relay keeps device labels.
    assert passes.awareness_name(OWNER_ID, VAULT_ID) is None
    share = make_share(database, VAULT_ID, user_id, "editor")
    assert passes.awareness_name(user_id, VAULT_ID) == "Verified collaborator"
    assert passes.awareness_name(OWNER_ID, VAULT_ID) == "Owner"
    with database.connect() as conn:
        conn.execute("UPDATE users SET display_name = 'Renamed' WHERE id = ?", (user_id,))
    with TestClient(internal_app) as client:
        response = client.post("/internal/passes/validate", headers=_auth(), json={
            "sub": OWNER_ID, "sid": SESSION_ID, "doc": NOTE_ID, "mode": "edit",
        })
        assert response.json()["awareness_name"] == "Owner"
    assert passes.awareness_name(user_id, VAULT_ID) == "Renamed"
    with database.connect() as conn:
        conn.execute("UPDATE vault_shares SET status = 'removed' WHERE id = ?", (share,))
    assert passes.awareness_name(OWNER_ID, VAULT_ID) is None


@pytest.mark.parametrize("loss", ["downgrade", "remove", "session", "inactive", "expired"])
def test_restore_store_rechecks_actor_under_write_lock(internal_app, database, clock, loss):
    from tests.conftest import make_share
    from tests.test_sync_documents import _insert_user

    user_id = "02" * 16
    _insert_user(database, clock, user_id, "editor@example.com", "Editor", role="member")
    share = make_share(database, VAULT_ID, user_id, "editor")
    with database.connect() as conn:
        conn.execute("UPDATE device_sessions SET user_id = ? WHERE id = ?", (user_id, SESSION_ID))
    documents = internal_app.state.documents
    before = Doc()
    before.get("content", type=Text).insert(0, "newer content")
    documents.store(NOTE_ID, bytes(before.get_update()), [])
    del before.get("content", type=Text)[:]
    before.get("content", type=Text).insert(0, "old version")
    with database.connect() as conn:
        if loss == "downgrade":
            conn.execute("UPDATE vault_shares SET role = 'viewer' WHERE id = ?", (share,))
        elif loss == "remove":
            conn.execute("DELETE FROM vault_shares WHERE id = ?", (share,))
        elif loss == "session":
            conn.execute("UPDATE device_sessions SET revoked_at = created_at WHERE id = ?", (SESSION_ID,))
        elif loss == "inactive":
            conn.execute("UPDATE users SET status = 'suspended' WHERE id = ?", (user_id,))
        else:
            conn.execute("UPDATE device_sessions SET expires_at = created_at WHERE id = ?", (SESSION_ID,))
    with TestClient(internal_app) as client:
        response = client.post(f"/internal/documents/{NOTE_ID}/store", headers=_auth(), json={
            "state": base64.b64encode(before.get_update()).decode(), "editors": [],
            "restore": {"user_id": user_id, "session_id": SESSION_ID},
        })
    assert response.status_code == 403
    assert documents.current_text(NOTE_ID) == "newer content"
from tests.test_route_inventory import assert_route_inventory


SECRET = bytes(range(16)) + bytes(range(0x80, 0x90))
assert len(SECRET) == 32
OWNER_ID = "01" * 16
VAULT_ID = "10" * 16
NOTE_ID = "20" * 16
TRASHED_NOTE_ID = "21" * 16
UNKNOWN_ID = "ff" * 16
SESSION_ID = "30" * 16


def _write_key(path: Path) -> None:
    path.write_bytes(
        Ed25519PrivateKey.generate().private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        )
    )


@pytest.fixture
def internal_app(database, tmp_path: Path, clock: FakeClock):
    now = format_utc(clock.now())
    with database.connect() as conn:
        conn.execute(
            """INSERT INTO users
               (id, email, display_name, role, status, plan, quota_bytes,
                used_bytes, created_at, updated_at)
               VALUES (?, 'owner@example.com', 'Owner', 'owner', 'active',
                       'default', 4096, 0, ?, ?)""",
            (OWNER_ID, now, now),
        )
        conn.execute(
            """INSERT INTO device_sessions
               (id, user_id, name, platform, created_at, last_seen_at, expires_at)
               VALUES (?, ?, 'Phone', 'android', ?, ?, ?)""",
            (SESSION_ID, OWNER_ID, now, now, "2027-12-03T00:00:00Z"),
        )
        conn.execute(
            """INSERT INTO vaults(id, owner_id, name, created_at, updated_at)
               VALUES (?, ?, 'Personal', ?, ?)""",
            (VAULT_ID, OWNER_ID, now, now),
        )
        for node_id, deleted in ((NOTE_ID, False), (TRASHED_NOTE_ID, True)):
            conn.execute(
                """INSERT INTO nodes
                   (id, vault_id, name, name_key, kind, created_at, updated_at,
                    deleted_at, purge_after)
                   VALUES (?, ?, ?, ?, 'note', ?, ?, ?, ?)""",
                (
                    node_id,
                    VAULT_ID,
                    node_id,
                    node_id,
                    now,
                    now,
                    now if deleted else None,
                    now if deleted else None,
                ),
            )
            conn.execute(
                "INSERT INTO documents(node_id, state, updated_at) VALUES (?, ?, ?)",
                (node_id, bytes(Doc().get_update()), now),
            )

    documents = DocumentService(
        database,
        LocalBlobStore(tmp_path / "blobs"),
        clock,
        FeedNotifier(),
    )
    key_path = tmp_path / "pass-key.pem"
    _write_key(key_path)
    issuer = PassIssuer(load_pass_keys(key_path, None), clock)
    passes = PassService(database, issuer)
    app = build_internal_app(documents, issuer, passes, SECRET)
    app.state.documents = documents
    return app


def _auth(secret: bytes = SECRET) -> dict[str, str]:
    return {"Authorization": "Bearer " + secret.hex()}


@pytest.mark.parametrize(
    "headers",
    [
        {},
        _auth(b"x" * len(SECRET)),
        _auth(SECRET[:8]),
        {"Authorization": "Basic " + SECRET.hex()},
    ],
)
def test_internal_secret_failures_are_concealed_as_404(
    internal_app,
    headers: dict[str, str],
) -> None:
    with TestClient(internal_app, raise_server_exceptions=False) as client:
        response = client.get("/internal/pass-keys", headers=headers)

    assert response.status_code == 404


def test_cli_generated_binary_secret_authenticates_internal_guard(
    internal_app,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    binary_secret = bytes(range(16)) + bytes(range(0x80, 0x90))
    monkeypatch.setattr(cli.secrets, "token_bytes", lambda length: binary_secret)
    secret_file = tmp_path / "generated-internal.secret"
    assert cli.main(["secret", "init", "--path", str(secret_file)]) == 0
    capsys.readouterr()
    generated_secret = secret_file.read_bytes()
    internal_app.state.internal_secret = generated_secret

    with TestClient(internal_app) as client:
        response = client.get(
            "/internal/pass-keys",
            headers={"Authorization": "Bearer " + generated_secret.hex()},
        )

    assert response.status_code == 200
    assert any(value < 0x20 for value in generated_secret)
    assert any(value >= 0x80 for value in generated_secret)


def test_pass_keys_route_returns_only_public_keys(internal_app) -> None:
    with TestClient(internal_app) as client:
        response = client.get("/internal/pass-keys", headers=_auth())

    assert response.status_code == 200
    assert len(response.json()["keys"]) == 1
    assert "d" not in response.json()["keys"][0]


def _client_state(text: str) -> bytes:
    doc = Doc()
    content = doc.get("content", type=Text)
    content += text
    return bytes(doc.get_update())


def _extend_state(state: bytes, suffix: str) -> bytes:
    doc = Doc()
    doc.apply_update(state)
    content = doc.get("content", type=Text)
    content += suffix
    return bytes(doc.get_update())


def test_internal_load_store_round_trip(internal_app) -> None:
    state = _client_state("hello from the sync server")
    body = {
        "state": base64.b64encode(state).decode("ascii"),
        "editors": [{"user_id": OWNER_ID, "session_id": "30" * 16}],
    }
    with TestClient(internal_app) as client:
        stored = client.post(
            f"/internal/documents/{NOTE_ID}/store", headers=_auth(), json=body
        )
        loaded = client.post(
            f"/internal/documents/{NOTE_ID}/load", headers=_auth()
        )

    assert stored.status_code == 204 and stored.content == b""
    assert loaded.status_code == 200
    assert loaded.headers["content-type"] == "application/octet-stream"
    loaded_doc = Doc()
    loaded_doc.apply_update(loaded.content)
    assert str(loaded_doc.get("content", type=Text)) == "hello from the sync server"


def test_snapshot_store_merges_and_forces_before_restore_atomically(
    internal_app,
) -> None:
    state_a = _client_state("text A")
    state_b = _extend_state(state_a, " then B")
    with TestClient(internal_app) as client:
        first = client.post(
            f"/internal/documents/{NOTE_ID}/store",
            headers=_auth(),
            json={
                "state": base64.b64encode(state_a).decode("ascii"),
                "editors": [],
            },
        )
        snapshotted = client.post(
            f"/internal/documents/{NOTE_ID}/store",
            headers=_auth(),
            json={
                "state": base64.b64encode(state_b).decode("ascii"),
                "editors": [
                    {"user_id": OWNER_ID, "session_id": SESSION_ID}
                ],
                "snapshot": "before-restore",
            },
        )

    assert first.status_code == snapshotted.status_code == 204
    assert internal_app.state.documents.current_text(NOTE_ID) == "text A then B"
    versions = [
        version
        for version in internal_app.state.documents.list_versions(
            OWNER_ID, NOTE_ID
        )
        if version.reason == "before-restore"
    ]
    assert len(versions) == 1
    assert internal_app.state.documents.version_text(
        OWNER_ID, NOTE_ID, versions[0].id
    ) == "text A then B"


def test_snapshot_store_rejects_trashed_note_without_merging(
    internal_app,
) -> None:
    with TestClient(internal_app) as client:
        response = client.post(
            f"/internal/documents/{TRASHED_NOTE_ID}/store",
            headers=_auth(),
            json={
                "state": base64.b64encode(
                    _client_state("must not be merged")
                ).decode("ascii"),
                "editors": [],
                "snapshot": "before-restore",
            },
        )

    assert response.status_code == 404
    with internal_app.state.documents._db.connect() as connection:
        connection.execute(
            """UPDATE nodes
               SET deleted_at = NULL, purge_after = NULL
               WHERE id = ?""",
            (TRASHED_NOTE_ID,),
        )
    assert internal_app.state.documents.current_text(TRASHED_NOTE_ID) == ""


def test_store_merges_trashed_note_but_load_still_conceals_it(
    internal_app,
) -> None:
    body = {
        "state": base64.b64encode(_client_state("secret")).decode("ascii"),
        "editors": [],
    }
    with TestClient(internal_app) as client:
        stored = client.post(
            f"/internal/documents/{TRASHED_NOTE_ID}/store", headers=_auth(), json=body
        )
        loaded = client.post(
            f"/internal/documents/{TRASHED_NOTE_ID}/load", headers=_auth()
        )

    assert stored.status_code == 204
    assert loaded.status_code == 404


def test_store_and_load_conceal_unknown_node(internal_app) -> None:
    body = {
        "state": base64.b64encode(_client_state("secret")).decode("ascii"),
        "editors": [],
    }
    with TestClient(internal_app) as client:
        stored = client.post(
            f"/internal/documents/{UNKNOWN_ID}/store", headers=_auth(), json=body
        )
        loaded = client.post(
            f"/internal/documents/{UNKNOWN_ID}/load", headers=_auth()
        )

    assert stored.status_code == loaded.status_code == 404


def test_pass_validation_recomputes_live_session_and_note_policy(
    internal_app,
) -> None:
    body = {
        "sid": SESSION_ID,
        "sub": OWNER_ID,
        "doc": NOTE_ID,
        "mode": "edit",
    }
    with TestClient(internal_app) as client:
        accepted = client.post(
            "/internal/passes/validate", headers=_auth(), json=body
        )
        read_only = client.post(
            "/internal/passes/validate",
            headers=_auth(),
            json={**body, "mode": "read"},
        )
        trashed = client.post(
            "/internal/passes/validate",
            headers=_auth(),
            json={**body, "doc": TRASHED_NOTE_ID},
        )

    # R23: the owner-only roster carries no people-list label (null on the wire).
    assert accepted.status_code == 200 and accepted.json() == {"mode": "edit", "root_id": VAULT_ID, "awareness_name": None}
    assert read_only.status_code == 200 and read_only.json() == {"mode": "read", "root_id": VAULT_ID, "awareness_name": None}
    assert trashed.status_code == 403 and trashed.content == b""


def test_revision_6_pass_is_issued_then_validated_through_the_relay_path(
    internal_app,
) -> None:
    with internal_app.state.documents._db.connect() as connection:
        connection.execute(
            "UPDATE vaults SET min_client_revision = 6 WHERE id = ?",
            (VAULT_ID,),
        )
    grants = internal_app.state.pass_service.issue_batch(
        OWNER_ID,
        SESSION_ID,
        [NOTE_ID],
        client_revision=6,
    )
    assert [(grant.node_id, grant.mode) for grant in grants] == [
        (NOTE_ID, "edit")
    ]

    with TestClient(internal_app, raise_server_exceptions=False) as client:
        response = client.post(
            "/internal/passes/validate",
            headers=_auth(),
            json={
                "sid": SESSION_ID,
                "sub": OWNER_ID,
                "doc": NOTE_ID,
                "mode": "edit",
            },
        )

    assert response.status_code == 200
    assert response.json() == {
        "mode": "edit",
        "root_id": VAULT_ID,
        "awareness_name": None,
    }


def test_pass_validation_rejects_revoked_session(internal_app) -> None:
    with internal_app.state.documents._db.connect() as connection:
        connection.execute(
            "UPDATE device_sessions SET revoked_at = ? WHERE id = ?",
            ("2026-12-03T00:00:00Z", SESSION_ID),
        )
    with TestClient(internal_app) as client:
        response = client.post(
            "/internal/passes/validate",
            headers=_auth(),
            json={
                "sid": SESSION_ID,
                "sub": OWNER_ID,
                "doc": NOTE_ID,
                "mode": "edit",
            },
        )

    assert response.status_code == 403 and response.content == b""


def test_store_rejects_malformed_document_state(internal_app) -> None:
    with TestClient(internal_app, raise_server_exceptions=False) as client:
        response = client.post(
            f"/internal/documents/{NOTE_ID}/store",
            headers=_auth(),
            json={
                "state": base64.b64encode(b"not a yjs update").decode("ascii"),
                "editors": [],
            },
        )

    assert response.status_code == 422


def test_internal_body_limit_is_32_mib(internal_app) -> None:
    oversized = b"{" + b" " * (33 * 1024 * 1024)
    with TestClient(internal_app, raise_server_exceptions=False) as client:
        response = client.post(
            f"/internal/documents/{NOTE_ID}/store",
            headers={**_auth(), "Content-Type": "application/json"},
            content=oversized,
        )

    assert response.status_code == 413


def test_internal_app_has_no_documentation_routes(internal_app) -> None:
    paths = {getattr(route, "path", None) for route in internal_app.routes}
    assert "/docs" not in paths
    assert "/openapi.json" not in paths


def test_every_internal_route_has_exactly_the_internal_guard(internal_app) -> None:
    assert_route_inventory(
        internal_app.routes,
        expose_docs=False,
        internal=True,
    )


def test_sync_observations_are_absent_when_insecure_features_are_off(
    settings: Settings,
    tmp_path: Path,
    clock: FakeClock,
    mailer,
) -> None:
    from tests.test_api_sync import FakeSyncClient, _sync_settings

    configured = _sync_settings(settings, tmp_path)
    assert configured.allow_insecure_test_features is False
    database = Database(configured.data_dir / "akashic.db")
    database.migrate()
    app = create_app(
        configured,
        clock=clock,
        mailer=mailer,
        sync_client=FakeSyncClient(),
    )
    assert app.internal_app is not None

    paths = {getattr(route, "path", None) for route in app.internal_app.routes}
    assert "/internal/e2e/sync-observations" not in paths
    with TestClient(app.internal_app, raise_server_exceptions=False) as client:
        response = client.get(
            "/internal/e2e/sync-observations",
            headers=_auth(b"i" * 32),
        )
    assert response.status_code == 404
    assert all(
        not isinstance(layer, SyncObservationMiddleware)
        for layer in _public_middleware_stack(app)
    )


def test_sync_observations_require_flag_and_internal_auth(
    settings: Settings,
    tmp_path: Path,
    clock: FakeClock,
    mailer,
) -> None:
    from tests.test_api_sync import FakeSyncClient, _sync_settings

    configured = replace(
        _sync_settings(settings, tmp_path),
        allow_insecure_test_features=True,
    )
    database = Database(configured.data_dir / "akashic.db")
    database.migrate()
    app = create_app(
        configured,
        clock=clock,
        mailer=mailer,
        sync_client=FakeSyncClient(),
    )
    assert app.internal_app is not None

    paths = {getattr(route, "path", None) for route in app.internal_app.routes}
    assert "/internal/e2e/sync-observations" in paths
    with TestClient(app.internal_app, raise_server_exceptions=False) as client:
        concealed = client.get("/internal/e2e/sync-observations")
        allowed = client.get(
            "/internal/e2e/sync-observations",
            headers=_auth(b"i" * 32),
        )
    assert concealed.status_code == 404
    assert allowed.status_code == 200
    assert sum(
        isinstance(layer, SyncObservationMiddleware)
        for layer in _public_middleware_stack(app)
    ) == 1


def _public_middleware_stack(app: Any) -> list[Any]:
    layers: list[Any] = []
    current = app
    while current is not None and current not in layers:
        layers.append(current)
        current = getattr(current, "app", None)
    return layers


def test_public_inventory_rejects_internal_service_guard(app) -> None:
    @app.fastapi.get("/wrong-app", dependencies=[Depends(internal_service)])
    def wrong_app() -> dict[str, bool]:
        return {"ok": True}

    with pytest.raises(AssertionError, match="internal_service"):
        assert_route_inventory(app.fastapi.routes, expose_docs=False)


def test_partial_sync_configuration_is_rejected() -> None:
    complete = {
        "KAPI_INTERNAL_SOCKET": "/run/akashic/kapi.sock",
        "KAPI_SYNC_SOCKET": "/run/akashic/sync.sock",
        "KAPI_INTERNAL_SECRET_FILE": "/run/secrets/internal",
        "KAPI_PASS_SIGNING_KEY_FILE": "/run/secrets/pass.pem",
        "KAPI_SYNC_URL": "wss://sync.example.test",
    }
    for missing in complete:
        partial = dict(complete)
        del partial[missing]
        with pytest.raises(ConfigError, match="sync"):
            Settings.from_env(partial)

    disabled = Settings.from_env({})
    assert disabled.sync_enabled is False


@pytest.mark.parametrize(
    "url",
    [
        "ws://sync.example.test",
        "http://127.0.0.1:8090",
        "wss://user:password@sync.example.test",
    ],
)
def test_sync_url_rejects_insecure_or_invalid_values(url: str) -> None:
    env = {
        "KAPI_INTERNAL_SOCKET": "/run/akashic/kapi.sock",
        "KAPI_SYNC_SOCKET": "/run/akashic/sync.sock",
        "KAPI_INTERNAL_SECRET_FILE": "/run/secrets/internal",
        "KAPI_PASS_SIGNING_KEY_FILE": "/run/secrets/pass.pem",
        "KAPI_SYNC_URL": url,
    }
    with pytest.raises(ConfigError, match="KAPI_SYNC_URL"):
        Settings.from_env(env)


def test_sync_url_allows_wss_and_loopback_ws() -> None:
    base = {
        "KAPI_INTERNAL_SOCKET": "/run/akashic/kapi.sock",
        "KAPI_SYNC_SOCKET": "/run/akashic/sync.sock",
        "KAPI_INTERNAL_SECRET_FILE": "/run/secrets/internal",
        "KAPI_PASS_SIGNING_KEY_FILE": "/run/secrets/pass.pem",
    }
    assert Settings.from_env(
        {**base, "KAPI_SYNC_URL": "wss://sync.example.test/live"}
    ).sync_enabled
    assert Settings.from_env(
        {**base, "KAPI_SYNC_URL": "ws://127.0.0.1:8090"}
    ).sync_enabled


def test_max_connections_bounds() -> None:
    assert Settings.from_env({}).max_connections == 256
    assert Settings.from_env({"KAPI_MAX_CONNECTIONS": "64"}).max_connections == 64
    with pytest.raises(ConfigError, match="64 and 4096"):
        Settings.from_env({"KAPI_MAX_CONNECTIONS": "63"})


def test_build_servers_leaves_internal_socket_binding_to_our_code(
    settings: Settings,
    internal_app,
) -> None:
    configured = replace(
        settings,
        internal_socket=Path("/run/akashic/kapi.sock"),
        sync_socket=Path("/run/akashic/sync.sock"),
        internal_secret_file=Path("/run/secrets/internal"),
        pass_signing_key_file=Path("/run/secrets/pass.pem"),
        sync_url="wss://sync.example.test",
        max_connections=777,
    )
    public_app = object()

    public_server, internal_server = build_servers(
        configured, public_app, internal_app
    )

    assert public_server.config.app is public_app
    assert public_server.config.ws == "wsproto"
    assert public_server.config.limit_concurrency == 777
    assert internal_server.config.app is internal_app
    assert internal_server.config.uds is None
    assert internal_server.config.host is None
    assert internal_server.config.port is None


def test_internal_socket_is_restrictive_immediately_after_bind(
    tmp_path: Path,
) -> None:
    path = tmp_path / "internal.sock"
    path.write_text("stale")

    listener = _bind_unix_socket(path)
    try:
        assert stat.S_ISSOCK(path.stat().st_mode)
        assert stat.S_IMODE(path.stat().st_mode) == 0o660
    finally:
        listener.close()
        path.unlink()
