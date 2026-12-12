from __future__ import annotations

import hashlib
import json
import re
import threading
from collections.abc import Sequence
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any, Callable

import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from fastapi.routing import APIRoute
from fastapi.testclient import TestClient
from pycrdt import Doc, Text

from knowledge_api.app import create_app
from knowledge_api.clock import format_utc
from knowledge_api.config import Settings
from knowledge_api.db import Database
from knowledge_api.sync.documents import Editor
from knowledge_api.sync.models import TreeOp
from tests.conftest import FakeClock, make_share
from tests.test_api_v2 import _auth, _error, _exchange, _user
from tests.test_route_inventory import assert_route_inventory, walk_routes


VAULT_ID = "10" * 16
OTHER_VAULT_ID = "11" * 16
NEW_VAULT_ID = "12" * 16
NOTE_ID = "20" * 16
OTHER_NOTE_ID = "21" * 16
TRASHED_NOTE_ID = "22" * 16
UNKNOWN_ID = "ff" * 16
CREATE_NODE_ID = "30" * 16
OP_ID = "40" * 16


def _document_state(text: str) -> bytes:
    document = Doc()
    content = document.get("content", type=Text)
    content += text
    return bytes(document.get_update())


def _write_pass_key(path: Path) -> None:
    path.write_bytes(
        Ed25519PrivateKey.generate().private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        )
    )


def _sync_settings(settings: Settings, tmp_path: Path) -> Settings:
    internal_secret = tmp_path / "internal.secret"
    internal_secret.write_bytes(b"i" * 32)
    pass_key = tmp_path / "pass-key.pem"
    _write_pass_key(pass_key)
    return replace(
        settings,
        max_body_bytes=16 * 1024,
        internal_socket=tmp_path / "knowledge.sock",
        sync_socket=tmp_path / "sync.sock",
        internal_secret_file=internal_secret,
        pass_signing_key_file=pass_key,
        sync_url="wss://sync.example.test/live",
    )


@dataclass
class FakeSyncClient:
    flushed_text: str = "current text"
    previous_text: str = "current text"
    failure: Exception | None = None
    flush_failure: Exception | None = None
    flush_calls: list[str] = field(default_factory=list)
    flush_dirty_calls: list[tuple[tuple[str, ...], float]] = field(default_factory=list)
    flush_dirty_failure: Exception | None = None
    on_flush_dirty: Callable[[tuple[str, ...], float], None] | None = None
    calls: list[tuple[str, str]] = field(default_factory=list)
    on_replace: Callable[[str, str], None] | None = None
    failure_after_replace: Exception | None = None

    def kick(
        self,
        kind: str,
        target_id: str,
        *,
        timeout: float | None = None,
    ) -> None:
        del kind, target_id, timeout

    def replace_text(self, node_id: str, text: str, *, user_id: str, session_id: str) -> str:
        self.calls.append((node_id, text))
        if self.failure is not None:
            raise self.failure
        if self.on_replace is not None:
            self.on_replace(node_id, text)
        if self.failure_after_replace is not None:
            raise self.failure_after_replace
        return self.previous_text

    def flush(self, node_id: str) -> str:
        self.flush_calls.append(node_id)
        if self.flush_failure is not None:
            raise self.flush_failure
        return self.flushed_text

    def flush_dirty(self, node_ids: Sequence[str], *, timeout: float) -> None:
        ids = tuple(node_ids)
        self.flush_dirty_calls.append((ids, timeout))
        if self.on_flush_dirty is not None:
            self.on_flush_dirty(ids, timeout)
        if self.flush_dirty_failure is not None:
            raise self.flush_dirty_failure


@dataclass
class SyncCase:
    app: Any
    client: TestClient
    sync: FakeSyncClient
    owner_token: str
    other_token: str
    owner_id: str
    other_id: str
    version_id: str

    @property
    def headers(self) -> dict[str, str]:
        return _auth(self.owner_token)


@pytest.mark.parametrize("loss", ["downgrade", "remove", "revoke_session"])
def test_restore_revalidates_after_flush(sync_case, monkeypatch, loss):
    case = sync_case
    db = case.app.database
    share = make_share(db, VAULT_ID, case.other_id, "editor")
    original_flush = case.sync.flush

    def lose_access(node_id):
        with db.connect() as conn:
            if loss == "downgrade":
                conn.execute("UPDATE vault_shares SET role = 'viewer' WHERE id = ?", (share,))
            elif loss == "remove":
                conn.execute("UPDATE vault_shares SET status = 'removed' WHERE id = ?", (share,))
            else:
                conn.execute("UPDATE device_sessions SET revoked_at = created_at WHERE user_id = ?", (case.other_id,))
        return original_flush(node_id)

    monkeypatch.setattr(case.sync, "flush", lose_access)
    response = case.client.post(
        f"/v2/notes/{NOTE_ID}/versions/{case.version_id}/restore",
        headers=_auth(case.other_token), json={},
    )
    assert response.status_code == 404
    assert case.sync.calls == []
    with db.connect() as conn:
        assert conn.execute("SELECT count(*) FROM versions WHERE reason IN ('before-restore', 'restored')").fetchone()[0] == 0
        assert conn.execute("SELECT count(*) FROM audit_events WHERE action = 'version.restored'").fetchone()[0] == 0


@pytest.fixture
def sync_case(
    settings: Settings,
    tmp_path: Path,
    clock: FakeClock,
    mailer,
) -> SyncCase:
    configured = _sync_settings(settings, tmp_path)
    Database(configured.data_dir / "akashic.db").migrate()
    sync = FakeSyncClient()
    app = create_app(configured, clock=clock, mailer=mailer, sync_client=sync)
    with TestClient(app, raise_server_exceptions=False) as client:
        owner_pair = _exchange(client, app, _user(app, "owner"))
        other_pair = _exchange(client, app, _user(app, "other"))
        owner_id = owner_pair.user.id
        other_id = other_pair.user.id

        app.tree_service.create_vault(owner_id, owner_pair.device_session_id, VAULT_ID, "Personal")
        app.tree_service.create_vault(other_id, other_pair.device_session_id, OTHER_VAULT_ID, "Other")
        app.tree_service.apply_ops(
            owner_id,
            owner_pair.device_session_id,
            VAULT_ID,
            [
                TreeOp(OP_ID, "create", NOTE_ID, name="note.md", kind="note"),
                TreeOp("41" * 16, "create", TRASHED_NOTE_ID, name="trash.md", kind="note"),
            ],
        )
        app.tree_service.apply_ops(
            owner_id,
            owner_pair.device_session_id,
            VAULT_ID,
            [TreeOp("42" * 16, "delete", TRASHED_NOTE_ID, expected_revision=1)],
        )
        app.tree_service.apply_ops(
            other_id,
            other_pair.device_session_id,
            OTHER_VAULT_ID,
            [TreeOp("43" * 16, "create", OTHER_NOTE_ID, name="other.md", kind="note")],
        )

        editor = Editor(owner_id, owner_pair.device_session_id)
        app.documents.store(NOTE_ID, _document_state("old text"), [editor])
        version_id = app.documents.list_versions(owner_id, NOTE_ID)[0].id
        app.documents.store(NOTE_ID, _document_state("current text"), [editor])

        other_editor = Editor(other_id, other_pair.device_session_id)
        app.documents.store(OTHER_NOTE_ID, _document_state("private text"), [other_editor])

        def replace_document(node_id: str, text: str) -> None:
            encoded = text.encode("utf-8")
            with app.database.connect() as connection:
                connection.execute(
                    """UPDATE documents
                       SET state = ?, text_sha256 = ?, text_size = ?, changed_at = ?,
                           updated_at = ?
                       WHERE node_id = ?""",
                    (
                        _document_state(text),
                        hashlib.sha256(encoded).hexdigest(),
                        len(encoded),
                        format_utc(app.clock.now()),
                        format_utc(app.clock.now()),
                        node_id,
                    ),
                )

        sync.on_replace = replace_document
        yield SyncCase(
            app=app,
            client=client,
            sync=sync,
            owner_token=owner_pair.access_token,
            other_token=other_pair.access_token,
            owner_id=owner_id,
            other_id=other_id,
            version_id=version_id,
        )


_REQUEST_ID_VALUE = re.compile(rb'("request_id"\s*:\s*")([^"]*)(")')


def _without_request_id(
    response: Any,
    status: int = 404,
    code: str = "not_found",
) -> bytes:
    _error(response, status, code)
    matches = list(_REQUEST_ID_VALUE.finditer(response.content))
    assert len(matches) == 1
    match = matches[0]
    return (
        response.content[: match.start(2)]
        + b"<request-id>"
        + response.content[match.end(2) :]
    )


def _set_stored_text(case: SyncCase, text: str) -> None:
    encoded = text.encode("utf-8")
    now = format_utc(case.app.clock.now())
    with case.app.database.connect() as connection:
        connection.execute(
            """UPDATE documents
               SET state = ?, text_sha256 = ?, text_size = ?, changed_at = ?,
                   updated_at = ?
               WHERE node_id = ?""",
            (
                _document_state(text),
                hashlib.sha256(encoded).hexdigest(),
                len(encoded),
                now,
                now,
                NOTE_ID,
            ),
        )


def _version_reasons_and_texts(case: SyncCase) -> list[tuple[str, str]]:
    with case.app.database.connect() as connection:
        rows = connection.execute(
            "SELECT id, reason FROM versions WHERE node_id = ? ORDER BY rowid",
            (NOTE_ID,),
        ).fetchall()
    return [
        (
            row["reason"],
            case.app.documents.version_text(case.owner_id, NOTE_ID, row["id"]),
        )
        for row in rows
    ]


def _blob_files(case: SyncCase) -> dict[Path, bytes]:
    root = case.app.database.path.parent / "blobs"
    return {
        path.relative_to(root): path.read_bytes()
        for path in root.rglob("*")
        if path.is_file()
    }


def test_vault_tree_ops_feed_passes_versions_and_trash_happy_paths(sync_case: SyncCase) -> None:
    case = sync_case
    listed = case.client.get("/v2/vaults", headers=case.headers)
    assert listed.status_code == 200
    assert listed.json() == {
        "vaults": [{"id": VAULT_ID, "name": "Personal", "role": "owner", "owner_name": "owner"}]
    }

    created = case.client.post(
        "/v2/vaults",
        headers=case.headers,
        json={"id": NEW_VAULT_ID, "name": "New vault"},
    )
    repeated = case.client.post(
        "/v2/vaults",
        headers=case.headers,
        json={"id": NEW_VAULT_ID, "name": "ignored on retry"},
    )
    assert created.status_code == 201
    assert created.json() == {
        "vault": {"id": NEW_VAULT_ID, "name": "New vault", "role": "owner", "owner_name": "owner"}
    }
    assert repeated.status_code == 200 and repeated.json() == created.json()

    tree = case.client.get(f"/v2/vaults/{VAULT_ID}/tree", headers=case.headers)
    assert tree.status_code == 200
    assert tree.json()["seq"] >= 3
    assert [node["id"] for node in tree.json()["nodes"]] == [NOTE_ID]

    operation = case.client.post(
        f"/v2/vaults/{VAULT_ID}/ops",
        headers=case.headers,
        json={
            "ops": [
                {
                    "op_id": "44" * 16,
                    "type": "create",
                    "node_id": CREATE_NODE_ID,
                    "parent_id": None,
                    "name": "created",
                    "kind": "folder",
                    "expected_revision": None,
                }
            ]
        },
    )
    assert operation.status_code == 200
    assert operation.json()["results"][0]["status"] == "ok"
    assert operation.json()["results"][0]["node"]["id"] == CREATE_NODE_ID

    feed = case.client.get(
        f"/v2/vaults/{VAULT_ID}/feed?after=0&limit=500",
        headers=case.headers,
    )
    assert feed.status_code == 200
    assert feed.json()["events"]
    assert feed.json()["last_seq"] == feed.json()["events"][-1]["seq"]
    assert feed.json()["reset"] is False

    trash = case.client.get(f"/v2/vaults/{VAULT_ID}/trash", headers=case.headers)
    assert trash.status_code == 200
    assert [entry["node_id"] for entry in trash.json()["entries"]] == [TRASHED_NOTE_ID]

    passes = case.client.post(
        "/v2/passes",
        headers=case.headers,
        json={"node_ids": [NOTE_ID, OTHER_NOTE_ID, UNKNOWN_ID]},
    )
    assert passes.status_code == 200
    assert len(passes.json()["passes"]) == 1
    grant = passes.json()["passes"][0]
    assert grant["node_id"] == NOTE_ID
    assert grant["mode"] == "edit" and grant["expires_in"] == 300
    assert isinstance(grant["pass"], str) and grant["pass"]

    versions = case.client.get(f"/v2/notes/{NOTE_ID}/versions", headers=case.headers)
    assert versions.status_code == 200
    assert versions.json()["versions"][0]["id"] == case.version_id
    version = case.client.get(
        f"/v2/notes/{NOTE_ID}/versions/{case.version_id}",
        headers=case.headers,
    )
    assert version.status_code == 200 and version.json() == {"text": "old text"}

    restored = case.client.post(
        f"/v2/notes/{NOTE_ID}/versions/{case.version_id}/restore",
        headers=case.headers,
        json={},
    )
    assert restored.status_code == 200 and restored.json() == {"restored": True}
    assert case.sync.flush_calls == [NOTE_ID]
    assert case.sync.calls == [(NOTE_ID, "old text")]
    with case.app.database.connect() as connection:
        reasons = [
            row[0]
            for row in connection.execute(
                "SELECT reason FROM versions WHERE node_id = ? ORDER BY rowid",
                (NOTE_ID,),
            )
        ]
        audit = connection.execute(
            """SELECT actor_user_id, device_session_id, action, target_type, target_id
               FROM audit_events WHERE action = 'version.restored'"""
        ).fetchone()
    assert reasons == ["interval", "before-restore", "restored"]
    assert tuple(audit) == (
        case.owner_id,
        case.app.session_service.authenticate_access_token(case.owner_token).id,
        "version.restored",
        "version",
        case.version_id,
    )

    emptied = case.client.post(
        f"/v2/vaults/{VAULT_ID}/trash/empty",
        headers=case.headers,
        json={},
    )
    assert emptied.status_code == 200 and emptied.json() == {"purged": 1}


def test_concurrent_vault_repeats_return_one_created_and_one_existing(
    sync_case: SyncCase,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    service = sync_case.app.root_service
    original = service.create_legacy_root
    both_ready = threading.Barrier(2)
    barrier_calls = 0

    def simultaneous_create(*args: Any, **kwargs: Any) -> Any:
        nonlocal barrier_calls
        barrier_calls += 1
        both_ready.wait(timeout=5)
        return original(*args, **kwargs)

    monkeypatch.setattr(service, "create_legacy_root", simultaneous_create)

    def create() -> Any:
        return sync_case.client.post(
            "/v2/vaults",
            headers=sync_case.headers,
            json={"id": NEW_VAULT_ID, "name": "Concurrent"},
        )

    with ThreadPoolExecutor(max_workers=2) as executor:
        responses = list(executor.map(lambda _index: create(), range(2)))

    assert barrier_calls == 2
    assert sorted(response.status_code for response in responses) == [200, 201]
    assert responses[0].json() == responses[1].json() == {
        "vault": {"id": NEW_VAULT_ID, "name": "Concurrent", "role": "owner", "owner_name": "owner"}
    }


def test_legacy_create_vault_emits_exactly_one_root_added_event_across_retries(
    sync_case: SyncCase,
) -> None:
    before = sync_case.app.account_feed.page(sync_case.owner_id, after=0).cursor

    created = sync_case.client.post(
        "/v2/vaults",
        headers=sync_case.headers,
        json={"id": NEW_VAULT_ID, "name": "Legacy root"},
    )
    repeated = sync_case.client.post(
        "/v2/vaults",
        headers=sync_case.headers,
        json={"id": NEW_VAULT_ID, "name": "ignored on retry"},
    )

    assert (created.status_code, repeated.status_code) == (201, 200)
    assert repeated.json() == created.json()
    page = sync_case.app.account_feed.page(sync_case.owner_id, after=before)
    assert [(event.kind, event.root_id) for event in page.events] == [
        ("root.added", NEW_VAULT_ID)
    ]
    assert sync_case.app.account_feed.page(
        sync_case.owner_id,
        after=page.cursor,
    ).events == []


def test_legacy_create_vault_preserves_legacy_name_rules_and_single_event(
    sync_case: SyncCase,
) -> None:
    before = sync_case.app.account_feed.page(sync_case.owner_id, after=0).cursor

    created = sync_case.client.post(
        "/v2/vaults",
        headers=sync_case.headers,
        json={"id": NEW_VAULT_ID, "name": "Legacy: root"},
    )
    repeated = sync_case.client.post(
        "/v2/vaults",
        headers=sync_case.headers,
        json={"id": NEW_VAULT_ID, "name": "ignored: on retry"},
    )

    assert (created.status_code, repeated.status_code) == (201, 200)
    assert created.json() == repeated.json() == {
        "vault": {
            "id": NEW_VAULT_ID,
            "name": "Legacy: root",
            "role": "owner",
            "owner_name": "owner",
        }
    }
    page = sync_case.app.account_feed.page(sync_case.owner_id, after=before)
    assert [(event.kind, event.root_id) for event in page.events] == [
        ("root.added", NEW_VAULT_ID)
    ]


def test_create_vault_openapi_declares_created_and_idempotent_responses(
    sync_case: SyncCase,
) -> None:
    responses = sync_case.app.fastapi.openapi()["paths"]["/v2/vaults"]["post"][
        "responses"
    ]
    for status in ("200", "201"):
        assert responses[status]["content"]["application/json"]["schema"] == {
            "$ref": "#/components/schemas/CreateVaultResponse"
        }


@pytest.mark.parametrize(
    ("method", "foreign", "unknown", "body"),
    [
        ("GET", f"/v2/vaults/{OTHER_VAULT_ID}/tree", f"/v2/vaults/{UNKNOWN_ID}/tree", None),
        ("POST", f"/v2/vaults/{OTHER_VAULT_ID}/ops", f"/v2/vaults/{UNKNOWN_ID}/ops", {"ops": []}),
        ("GET", f"/v2/vaults/{OTHER_VAULT_ID}/feed?after=0", f"/v2/vaults/{UNKNOWN_ID}/feed?after=0", None),
        ("GET", f"/v2/vaults/{OTHER_VAULT_ID}/trash", f"/v2/vaults/{UNKNOWN_ID}/trash", None),
        ("POST", f"/v2/vaults/{OTHER_VAULT_ID}/trash/empty", f"/v2/vaults/{UNKNOWN_ID}/trash/empty", {}),
        ("GET", f"/v2/notes/{OTHER_NOTE_ID}/versions", f"/v2/notes/{UNKNOWN_ID}/versions", None),
        (
            "GET",
            f"/v2/notes/{OTHER_NOTE_ID}/versions/{UNKNOWN_ID}",
            f"/v2/notes/{UNKNOWN_ID}/versions/{UNKNOWN_ID}",
            None,
        ),
        (
            "POST",
            f"/v2/notes/{OTHER_NOTE_ID}/versions/{UNKNOWN_ID}/restore",
            f"/v2/notes/{UNKNOWN_ID}/versions/{UNKNOWN_ID}/restore",
            {},
        ),
    ],
)
def test_foreign_and_unknown_resources_have_identical_not_found_envelopes(
    sync_case: SyncCase,
    method: str,
    foreign: str,
    unknown: str,
    body: dict[str, Any] | None,
) -> None:
    kwargs: dict[str, Any] = {"headers": sync_case.headers}
    if body is not None:
        kwargs["json"] = body
    concealed = sync_case.client.request(method, foreign, **kwargs)
    missing = sync_case.client.request(method, unknown, **kwargs)
    assert _without_request_id(concealed) == _without_request_id(missing)


def test_unknown_version_matches_a_foreign_version(sync_case: SyncCase) -> None:
    foreign = sync_case.client.get(
        f"/v2/notes/{OTHER_NOTE_ID}/versions/{sync_case.version_id}",
        headers=sync_case.headers,
    )
    unknown = sync_case.client.get(
        f"/v2/notes/{NOTE_ID}/versions/{UNKNOWN_ID}",
        headers=sync_case.headers,
    )
    assert _without_request_id(foreign) == _without_request_id(unknown)


def test_foreign_and_unknown_pass_ids_are_equally_omitted(sync_case: SyncCase) -> None:
    foreign = sync_case.client.post(
        "/v2/passes",
        headers=sync_case.headers,
        json={"node_ids": [OTHER_NOTE_ID]},
    )
    unknown = sync_case.client.post(
        "/v2/passes",
        headers=sync_case.headers,
        json={"node_ids": [UNKNOWN_ID]},
    )
    assert foreign.status_code == unknown.status_code == 200
    assert foreign.json() == unknown.json() == {"passes": []}


def test_ops_has_64_kib_override_and_me_keeps_default_limit(sync_case: SyncCase) -> None:
    large_ops = [
        {
            "op_id": f"{number:032x}",
            "type": "create",
            "node_id": f"{number + 1000:032x}",
            "parent_id": None,
            "name": "x" * 450,
            "kind": "folder",
        }
        for number in range(100)
    ]
    encoded = json.dumps({"ops": large_ops}).encode()
    assert 58 * 1024 < len(encoded) < 64 * 1024
    accepted = sync_case.client.post(
        f"/v2/vaults/{VAULT_ID}/ops",
        headers={**sync_case.headers, "Content-Type": "application/json"},
        content=encoded,
    )
    assert accepted.status_code == 200

    too_large = sync_case.client.post(
        f"/v2/vaults/{VAULT_ID}/ops",
        headers={**sync_case.headers, "Content-Type": "application/json"},
        content=json.dumps({"ops": [], "padding": "x" * (70 * 1024)}),
    )
    _error(too_large, 413, "payload_too_large")

    default_limit = sync_case.client.request(
        "GET",
        "/v2/me",
        headers={**sync_case.headers, "Content-Type": "application/json"},
        content=b"x" * (17 * 1024),
    )
    _error(default_limit, 413, "payload_too_large")


def test_batch_limits_use_too_many_ids(sync_case: SyncCase) -> None:
    operation = {
        "op_id": "51" * 16,
        "type": "delete",
        "node_id": UNKNOWN_ID,
        "expected_revision": 1,
    }
    ops = sync_case.client.post(
        f"/v2/vaults/{VAULT_ID}/ops",
        headers=sync_case.headers,
        json={"ops": [operation] * 101},
    )
    _error(ops, 422, "too_many_ids")

    passes = sync_case.client.post(
        "/v2/passes",
        headers=sync_case.headers,
        json={"node_ids": [UNKNOWN_ID] * 201},
    )
    _error(passes, 422, "too_many_ids")


@pytest.mark.parametrize(
    "operation",
    [
        {
            "op_id": "52" * 16,
            "type": "create",
            "node_id": "62" * 16,
            "parent_id": None,
            "name": "missing-kind.md",
        },
        {
            "op_id": "53" * 16,
            "type": "create",
            "node_id": "63" * 16,
            "name": "missing-parent.md",
            "kind": "note",
        },
        {
            "op_id": "54" * 16,
            "type": "rename",
            "node_id": NOTE_ID,
            "name": "renamed.md",
        },
        {
            "op_id": "55" * 16,
            "type": "move",
            "node_id": NOTE_ID,
            "parent_id": None,
        },
        {
            "op_id": "56" * 16,
            "type": "delete",
            "node_id": NOTE_ID,
        },
    ],
)
def test_operation_specific_required_fields_fail_validation_up_front(
    sync_case: SyncCase,
    operation: dict[str, Any],
) -> None:
    response = sync_case.client.post(
        f"/v2/vaults/{VAULT_ID}/ops",
        headers=sync_case.headers,
        json={"ops": [operation]},
    )

    _error(response, 422, "validation_failed")


def test_restore_replace_failure_keeps_durable_flushed_before_image(
    sync_case: SyncCase,
) -> None:
    case = sync_case
    case.sync.failure = RuntimeError("generic sync failure")
    with case.app.database.connect() as connection:
        before = {
            "document": tuple(
                connection.execute(
                    "SELECT * FROM documents WHERE node_id = ?", (NOTE_ID,)
                ).fetchone()
            ),
            "versions": [tuple(row) for row in connection.execute("SELECT * FROM versions ORDER BY rowid")],
            "blobs": [tuple(row) for row in connection.execute("SELECT * FROM blobs ORDER BY sha256")],
            "audit": [tuple(row) for row in connection.execute("SELECT * FROM audit_events ORDER BY seq")],
        }
    response = case.client.post(
        f"/v2/notes/{NOTE_ID}/versions/{case.version_id}/restore",
        headers=case.headers,
        json={},
    )
    _error(response, 503, "sync_unavailable")
    assert case.sync.flush_calls == [NOTE_ID]
    assert case.sync.calls == [(NOTE_ID, "old text")]

    with case.app.database.connect() as connection:
        after = {
            "document": tuple(
                connection.execute(
                    "SELECT * FROM documents WHERE node_id = ?", (NOTE_ID,)
                ).fetchone()
            ),
            "versions": [tuple(row) for row in connection.execute("SELECT * FROM versions ORDER BY rowid")],
            "blobs": [tuple(row) for row in connection.execute("SELECT * FROM blobs ORDER BY sha256")],
            "audit": [tuple(row) for row in connection.execute("SELECT * FROM audit_events ORDER BY seq")],
        }
    assert after["document"] != before["document"]
    assert after["audit"] == before["audit"]
    assert len(after["versions"]) == len(before["versions"]) + 1
    assert _version_reasons_and_texts(case)[-1] == (
        "before-restore",
        "current text",
    )
    assert _blob_files(case)


def test_restore_lost_replace_response_keeps_before_image_recoverable(
    sync_case: SyncCase,
) -> None:
    case = sync_case
    case.sync.on_replace = lambda _node_id, text: _set_stored_text(case, text)
    case.sync.failure_after_replace = TimeoutError("response lost")

    response = case.client.post(
        f"/v2/notes/{NOTE_ID}/versions/{case.version_id}/restore",
        headers=case.headers,
        json={},
    )

    _error(response, 503, "sync_unavailable")
    assert case.app.documents.current_text(NOTE_ID) == "old text"
    assert _version_reasons_and_texts(case)[-1] == (
        "before-restore",
        "current text",
    )


def test_restore_flush_failure_changes_nothing(sync_case: SyncCase) -> None:
    case = sync_case
    before = _version_reasons_and_texts(case)
    case.sync.flush_failure = RuntimeError("flush failed")

    response = case.client.post(
        f"/v2/notes/{NOTE_ID}/versions/{case.version_id}/restore",
        headers=case.headers,
        json={},
    )

    _error(response, 503, "sync_unavailable")
    assert case.sync.calls == []
    assert _version_reasons_and_texts(case) == before


def test_restore_forces_before_snapshot_when_current_matches_last_snapshot(
    sync_case: SyncCase,
) -> None:
    case = sync_case
    current_text = case.app.documents.current_text(NOTE_ID)
    session_id = case.app.session_service.authenticate_access_token(
        case.owner_token
    ).id
    with case.app.database.connect() as connection:
        connection.execute("BEGIN IMMEDIATE")
        current_version_id = case.app.documents.snapshot(
            connection,
            NOTE_ID,
            "idle",
            author_user_id=case.owner_id,
            session_id=session_id,
        )
    assert current_version_id is not None
    _set_stored_text(case, "old text")
    with case.app.database.connect() as connection:
        connection.execute("BEGIN IMMEDIATE")
        assert case.app.documents.snapshot(
            connection,
            NOTE_ID,
            "idle",
            author_user_id=case.owner_id,
            session_id=session_id,
        ) is not None
    case.sync.previous_text = "old text"
    case.sync.flushed_text = "old text"

    response = case.client.post(
        f"/v2/notes/{NOTE_ID}/versions/{current_version_id}/restore",
        headers=case.headers,
        json={},
    )

    assert response.status_code == 200
    assert _version_reasons_and_texts(case)[-2:] == [
        ("before-restore", "old text"),
        ("restored", current_text),
    ]


def test_restore_forces_restored_snapshot_when_target_matches_current(
    sync_case: SyncCase,
) -> None:
    case = sync_case
    session_id = case.app.session_service.authenticate_access_token(
        case.owner_token
    ).id
    with case.app.database.connect() as connection:
        connection.execute("BEGIN IMMEDIATE")
        assert case.app.documents.snapshot(
            connection,
            NOTE_ID,
            "idle",
            author_user_id=case.owner_id,
            session_id=session_id,
        ) is not None
    _set_stored_text(case, "old text")
    case.sync.previous_text = "old text"
    case.sync.flushed_text = "old text"

    response = case.client.post(
        f"/v2/notes/{NOTE_ID}/versions/{case.version_id}/restore",
        headers=case.headers,
        json={},
    )

    assert response.status_code == 200
    assert _version_reasons_and_texts(case)[-2:] == [
        ("before-restore", "old text"),
        ("restored", "old text"),
    ]


def test_restore_snapshots_sync_servers_previous_text_not_python_state(
    sync_case: SyncCase,
) -> None:
    sync_case.sync.previous_text = "newer live-server text"

    response = sync_case.client.post(
        f"/v2/notes/{NOTE_ID}/versions/{sync_case.version_id}/restore",
        headers=sync_case.headers,
        json={},
    )

    assert response.status_code == 200
    assert _version_reasons_and_texts(sync_case)[-3:] == [
        ("before-restore", "current text"),
        ("before-restore", "newer live-server text"),
        ("restored", "old text"),
    ]


def test_one_restore_records_one_before_restore_version(
    sync_case: SyncCase,
) -> None:
    case = sync_case
    session_id = case.app.session_service.authenticate_access_token(
        case.owner_token
    ).id

    def relay_replace(node_id: str, target_text: str) -> None:
        _set_stored_text(case, case.sync.previous_text)
        pre_replace_state = case.app.documents.load(node_id)
        assert pre_replace_state is not None
        assert case.app.documents.store(
            node_id,
            pre_replace_state,
            [Editor(case.owner_id, session_id)],
            snapshot="before-restore",
        )
        _set_stored_text(case, target_text)

    case.sync.on_replace = relay_replace

    response = case.client.post(
        f"/v2/notes/{NOTE_ID}/versions/{case.version_id}/restore",
        headers=case.headers,
        json={},
    )

    assert response.status_code == 200
    assert _version_reasons_and_texts(case) == [
        ("interval", "old text"),
        ("before-restore", "current text"),
        ("restored", "old text"),
    ]


def test_sync_capability_and_url_are_advertised_only_when_enabled(
    sync_case: SyncCase,
    client: TestClient,
    app,
) -> None:
    enabled = sync_case.client.get("/v2/capabilities", headers=sync_case.headers)
    assert enabled.status_code == 200
    assert enabled.json()["api"]["revision"] == 7
    assert {item["id"] for item in enabled.json()["capabilities"]} == {
        "connection-test",
        "accounts",
        "sync",
    }
    assert enabled.json()["sync"] == {"url": "wss://sync.example.test/live"}

    pair = _exchange(client, app)
    disabled = client.get("/v2/capabilities", headers=_auth(pair.access_token))
    assert disabled.status_code == 200
    assert disabled.json()["api"]["revision"] == 7
    assert {item["id"] for item in disabled.json()["capabilities"]} == {
        "connection-test",
        "accounts",
    }
    assert "sync" not in disabled.json()


@pytest.mark.parametrize(
    ("method", "path", "body"),
    [
        ("GET", "/v2/vaults", None),
        ("POST", "/v2/vaults", {"id": NEW_VAULT_ID, "name": "New"}),
        ("GET", f"/v2/vaults/{VAULT_ID}/tree", None),
        ("POST", f"/v2/vaults/{VAULT_ID}/ops", {"ops": []}),
        ("GET", f"/v2/vaults/{VAULT_ID}/feed?after=0", None),
        ("GET", f"/v2/vaults/{VAULT_ID}/trash", None),
        ("POST", f"/v2/vaults/{VAULT_ID}/trash/empty", {}),
        ("POST", "/v2/passes", {"node_ids": []}),
        ("GET", f"/v2/notes/{NOTE_ID}/versions", None),
        ("GET", f"/v2/notes/{NOTE_ID}/versions/{UNKNOWN_ID}", None),
        ("POST", f"/v2/notes/{NOTE_ID}/versions/{UNKNOWN_ID}/restore", {}),
    ],
)
def test_every_sync_route_reports_sync_disabled(
    client: TestClient,
    app,
    method: str,
    path: str,
    body: dict[str, Any] | None,
) -> None:
    pair = _exchange(client, app)
    kwargs: dict[str, Any] = {"headers": _auth(pair.access_token)}
    if body is not None:
        kwargs["json"] = body
    _error(client.request(method, path, **kwargs), 404, "sync_disabled")


def test_sync_authentication_precedes_version_and_body_parsing(client: TestClient) -> None:
    response = client.post(
        f"/v2/vaults/{VAULT_ID}/ops",
        headers={"Content-Type": "application/json", "X-Knowledge-Api-Version": "99"},
        content=b"{bad-json",
    )
    _error(response, 401, "auth_missing")


def test_pass_rate_limit_is_per_device_session(sync_case: SyncCase) -> None:
    for _ in range(600):
        response = sync_case.client.post(
            "/v2/passes", headers=sync_case.headers, json={"node_ids": []}
        )
        assert response.status_code == 200
    limited = sync_case.client.post(
        "/v2/passes", headers=sync_case.headers, json={"node_ids": []}
    )
    _error(limited, 429, "rate_limited")
    assert limited.headers["retry-after"] == "60"

    other = sync_case.client.post(
        "/v2/passes",
        headers=_auth(sync_case.other_token),
        json={"node_ids": []},
    )
    assert other.status_code == 200


def test_sync_rate_limit_policies_use_the_exact_per_session_values(
    sync_case: SyncCase,
) -> None:
    calls: list[tuple[str, int, float]] = []

    class RecordingLimiter:
        def allow(self, key: str, limit: int, window_s: float) -> bool:
            calls.append((key, limit, window_s))
            return True

    sync_case.app.fastapi.state.rate_limiter = RecordingLimiter()
    session_id = sync_case.app.session_service.authenticate_access_token(
        sync_case.owner_token
    ).id

    assert sync_case.client.post(
        f"/v2/vaults/{VAULT_ID}/ops",
        headers=sync_case.headers,
        json={"ops": []},
    ).status_code == 200
    assert sync_case.client.post(
        "/v2/passes",
        headers=sync_case.headers,
        json={"node_ids": []},
    ).status_code == 200
    assert sync_case.client.post(
        f"/v2/notes/{UNKNOWN_ID}/versions/{UNKNOWN_ID}/restore",
        headers=sync_case.headers,
        json={},
    ).status_code == 404

    assert calls == [
        (f"sync-ops:{session_id}", 120, 60),
        (f"sync-passes:{session_id}", 600, 60),
        (f"sync-restore:{session_id}", 30, 60),
    ]


def test_sync_route_inventory_is_complete_and_guarded(sync_case: SyncCase) -> None:
    assert_route_inventory(sync_case.app.fastapi.routes, expose_docs=False)
    expected = {
        ("GET", "/v2/vaults"),
        ("POST", "/v2/vaults"),
        ("GET", "/v2/vaults/{vault_id}/tree"),
        ("POST", "/v2/vaults/{vault_id}/ops"),
        ("GET", "/v2/vaults/{vault_id}/feed"),
        ("GET", "/v2/vaults/{vault_id}/trash"),
        ("POST", "/v2/vaults/{vault_id}/trash/empty"),
        ("POST", "/v2/passes"),
        ("GET", "/v2/notes/{node_id}/versions"),
        ("GET", "/v2/notes/{node_id}/versions/{version_id}"),
        ("POST", "/v2/notes/{node_id}/versions/{version_id}/restore"),
        ("GET", "/v2/roots"),
        ("POST", "/v2/roots"),
        ("PATCH", "/v2/roots/{root_id}"),
        ("POST", "/v2/roots/{root_id}/trash"),
        ("POST", "/v2/roots/{root_id}/restore"),
        ("POST", "/v2/roots/{root_id}/split"),
        ("GET", "/v2/roots/trash"),
    }
    found = {
        (method, route.path)
        for route in walk_routes(sync_case.app.fastapi.routes)
        if isinstance(route, APIRoute)
        for method in route.methods
        if (method, route.path) in expected
    }
    assert found == expected


def test_root_routes_create_list_rename_trash_and_restore(sync_case: SyncCase) -> None:
    root_id = "13" * 16
    created = sync_case.client.post(
        "/v2/roots",
        headers=sync_case.headers,
        json={"id": root_id, "name": "Project", "kind": "folder"},
    )
    assert created.status_code == 201
    assert created.json() == {
        "id": root_id,
        "name": "Project",
        "kind": "folder",
        "role": "owner",
        "owner_name": "owner",
        "parent": None,
        "lead_root_id": None,
    }
    repeated = sync_case.client.post(
        "/v2/roots",
        headers=sync_case.headers,
        json={"id": root_id, "name": "Project", "kind": "folder"},
    )
    assert repeated.status_code == 200 and repeated.json() == created.json()

    renamed = sync_case.client.patch(
        f"/v2/roots/{root_id}",
        headers=sync_case.headers,
        json={"name": "Renamed"},
    )
    assert renamed.status_code == 200
    assert renamed.json()["name"] == "Renamed"
    listed = sync_case.client.get("/v2/roots", headers=sync_case.headers)
    assert {root["id"] for root in listed.json()["roots"]} == {VAULT_ID, root_id}

    trashed = sync_case.client.post(
        f"/v2/roots/{root_id}/trash", headers=sync_case.headers, json={}
    )
    assert trashed.status_code == 204
    assert [root["id"] for root in sync_case.client.get(
        "/v2/roots/trash", headers=sync_case.headers
    ).json()["roots"]] == [root_id]
    restored = sync_case.client.post(
        f"/v2/roots/{root_id}/restore", headers=sync_case.headers, json={}
    )
    assert restored.status_code == 204
    assert sync_case.client.get(
        "/v2/roots/trash", headers=sync_case.headers
    ).json() == {"roots": []}


def test_old_vault_listing_omits_revision_6_and_trashed_roots(
    sync_case: SyncCase,
) -> None:
    trashed_id = "14" * 16
    sync_case.app.root_service.create_root(
        sync_case.owner_id,
        sync_case.app.session_service.authenticate_access_token(
            sync_case.owner_token
        ).id,
        root_id=trashed_id,
        name="Trashed",
        kind="folder",
    )
    sync_case.app.root_service.trash_root(
        sync_case.owner_id,
        sync_case.app.session_service.authenticate_access_token(
            sync_case.owner_token
        ).id,
        trashed_id,
    )
    with sync_case.app.database.connect() as connection:
        connection.execute(
            "UPDATE vaults SET min_client_revision = 6 WHERE id = ?", (VAULT_ID,)
        )

    response = sync_case.client.get("/v2/vaults?include=shared", headers=sync_case.headers)
    assert response.status_code == 200
    assert response.json() == {"vaults": []}


def test_revision_5_gets_update_required_across_root_data_routes(
    sync_case: SyncCase,
) -> None:
    file_id = "23" * 16
    sync_case.app.tree_service.apply_ops(
        sync_case.owner_id,
        sync_case.app.session_service.authenticate_access_token(
            sync_case.owner_token
        ).id,
        VAULT_ID,
        [TreeOp("45" * 16, "create", file_id, name="file.bin", kind="file")],
    )
    with sync_case.app.database.connect() as connection:
        connection.execute(
            "UPDATE vaults SET min_client_revision = 6 WHERE id = ?", (VAULT_ID,)
        )

    upload = {
        "intent_id": "46" * 16,
        "node_id": file_id,
        "sha256": hashlib.sha256(b"").hexdigest(),
        "size": 0,
        "base_version_id": None,
    }
    old_requests = (
        ("GET", f"/v2/vaults/{VAULT_ID}/tree", None),
        ("POST", f"/v2/vaults/{VAULT_ID}/ops", {"ops": []}),
        ("GET", f"/v2/vaults/{VAULT_ID}/feed?after=0", None),
        ("POST", "/v2/passes", {"node_ids": [NOTE_ID]}),
        ("POST", f"/v2/vaults/{VAULT_ID}/uploads", upload),
    )
    for method, path, body in old_requests:
        kwargs: dict[str, Any] = {"headers": sync_case.headers}
        if body is not None:
            kwargs["json"] = body
        _error(
            sync_case.client.request(method, path, **kwargs),
            426,
            "update_required",
        )

    current_headers = {
        **sync_case.headers,
        "X-Akashic-Client-Revision": "6",
    }
    for method, path, body in old_requests:
        kwargs = {"headers": current_headers}
        if body is not None:
            kwargs["json"] = body
        response = sync_case.client.request(method, path, **kwargs)
        assert response.status_code == 200, response.text


def test_revision_6_is_refused_on_a_split_root(sync_case: SyncCase) -> None:
    file_id = "24" * 16
    sync_case.app.tree_service.apply_ops(
        sync_case.owner_id,
        sync_case.app.session_service.authenticate_access_token(
            sync_case.owner_token
        ).id,
        VAULT_ID,
        [TreeOp("47" * 16, "create", file_id, name="split.bin", kind="file")],
    )
    with sync_case.app.database.connect() as connection:
        connection.execute(
            "UPDATE vaults SET min_client_revision = 7 WHERE id = ?", (VAULT_ID,)
        )

    upload = {
        "intent_id": "48" * 16,
        "node_id": file_id,
        "sha256": hashlib.sha256(b"").hexdigest(),
        "size": 0,
        "base_version_id": None,
    }
    requests = (
        ("GET", f"/v2/vaults/{VAULT_ID}/tree", None),
        ("POST", f"/v2/vaults/{VAULT_ID}/ops", {"ops": []}),
        ("GET", f"/v2/vaults/{VAULT_ID}/feed?after=0", None),
        ("POST", "/v2/passes", {"node_ids": [NOTE_ID]}),
        ("POST", f"/v2/vaults/{VAULT_ID}/uploads", upload),
    )
    revision_6 = {**sync_case.headers, "X-Akashic-Client-Revision": "6"}
    revision_7 = {**sync_case.headers, "X-Akashic-Client-Revision": "7"}
    for method, path, body in requests:
        kwargs: dict[str, Any] = {"headers": revision_6}
        if body is not None:
            kwargs["json"] = body
        _error(sync_case.client.request(method, path, **kwargs), 426, "update_required")

    for method, path, body in requests:
        kwargs = {"headers": revision_7}
        if body is not None:
            kwargs["json"] = body
        response = sync_case.client.request(method, path, **kwargs)
        assert response.status_code == 200, response.text


def test_revision_6_never_lists_a_nested_root(sync_case: SyncCase) -> None:
    nested_id = "15" * 16
    sync_case.app.root_service.create_root(
        sync_case.owner_id,
        sync_case.app.session_service.authenticate_access_token(
            sync_case.owner_token
        ).id,
        root_id=nested_id,
        name="Nested",
        kind="folder",
    )
    sync_case.app.placement_service.put(sync_case.owner_id, nested_id, "Nested")
    with sync_case.app.database.connect() as connection:
        cursor = connection.execute(
            "SELECT sequence FROM account_feed_state WHERE user_id = ?",
            (sync_case.owner_id,),
        ).fetchone()[0]
        connection.execute(
            "UPDATE vaults SET parent_root_id = ? WHERE id = ?",
            (VAULT_ID, nested_id),
        )
        sync_case.app.account_feed.append(
            connection,
            sync_case.owner_id,
            "root.updated",
            nested_id,
        )

    revision_6 = {**sync_case.headers, "X-Akashic-Client-Revision": "6"}
    revision_7 = {**sync_case.headers, "X-Akashic-Client-Revision": "7"}
    for headers, expected in ((revision_6, False), (revision_7, True)):
        roots = sync_case.client.get("/v2/roots", headers=headers)
        assert roots.status_code == 200, roots.text
        assert (nested_id in {root["id"] for root in roots.json()["roots"]}) is expected

        placements = sync_case.client.get("/v2/placements", headers=headers)
        assert placements.status_code == 200, placements.text
        assert (
            nested_id
            in {placement["root_id"] for placement in placements.json()["placements"]}
        ) is expected

        feed = sync_case.client.get(
            f"/v2/account/feed?after={cursor}",
            headers=headers,
        )
        assert feed.status_code == 200, feed.text
        assert (nested_id in {event["root_id"] for event in feed.json()["events"]}) is expected


def test_non_integer_client_revision_is_validation_failed(sync_case: SyncCase) -> None:
    response = sync_case.client.get(
        f"/v2/vaults/{VAULT_ID}/tree",
        headers={
            **sync_case.headers,
            "X-Akashic-Client-Revision": "six",
        },
    )
    _error(response, 400, "validation_failed")


def test_trashed_root_data_routes_are_concealed_from_owner_and_grantee(
    sync_case: SyncCase,
) -> None:
    file_id = "24" * 16
    session_id = sync_case.app.session_service.authenticate_access_token(
        sync_case.owner_token
    ).id
    make_share(sync_case.app.database, VAULT_ID, sync_case.other_id, "editor")
    sync_case.app.tree_service.apply_ops(
        sync_case.owner_id,
        session_id,
        VAULT_ID,
        [TreeOp("47" * 16, "create", file_id, name="file.bin", kind="file")],
    )
    sync_case.app.root_service.trash_root(
        sync_case.owner_id,
        session_id,
        VAULT_ID,
    )

    upload = {
        "intent_id": "48" * 16,
        "node_id": file_id,
        "sha256": hashlib.sha256(b"hidden").hexdigest(),
        "size": 6,
        "base_version_id": None,
    }
    for token in (sync_case.owner_token, sync_case.other_token):
        headers = {
            **_auth(token),
            "X-Akashic-Client-Revision": "6",
        }
        for method, path, body in (
            ("GET", f"/v2/vaults/{VAULT_ID}/tree", None),
            ("POST", f"/v2/vaults/{VAULT_ID}/ops", {"ops": []}),
            ("GET", f"/v2/vaults/{VAULT_ID}/feed?after=0", None),
            ("POST", f"/v2/vaults/{VAULT_ID}/uploads", upload),
        ):
            kwargs: dict[str, Any] = {"headers": headers}
            if body is not None:
                kwargs["json"] = body
            _error(sync_case.client.request(method, path, **kwargs), 404, "not_found")

        passes = sync_case.client.post(
            "/v2/passes",
            headers=headers,
            json={"node_ids": [NOTE_ID, file_id]},
        )
        _error(passes, 404, "not_found")
