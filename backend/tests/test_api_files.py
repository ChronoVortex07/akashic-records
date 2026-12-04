from __future__ import annotations

import hashlib
import logging
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Any

import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from fastapi.testclient import TestClient
from starlette.requests import ClientDisconnect, Request

from knowledge_api.app import create_app
from knowledge_api.config import PIECE_BYTES, Settings
from knowledge_api.db import Database
from knowledge_api.middleware import TimeoutMiddleware
from knowledge_api.sync.models import TreeOp
from tests.conftest import FakeClock
from tests.test_api_sync import FakeSyncClient
from tests.test_api_v2 import _auth, _error, _exchange, _user


VAULT_ID = "10" * 16
OTHER_VAULT_ID = "11" * 16
FILE_ID = "20" * 16
HTML_ID = "21" * 16
SVG_ID = "22" * 16
LARGE_ID = "23" * 16
OTHER_FILE_ID = "24" * 16
UNKNOWN_ID = "ff" * 16
PIECE_BODY_LIMIT = 4_259_840
THUMBNAIL_BODY_LIMIT = 49_152
JPEG = b"\xff\xd8\xffthumbnail-jpeg"


def _write_pass_key(path: Path) -> None:
    path.write_bytes(
        Ed25519PrivateKey.generate().private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        )
    )


def _file_settings(settings: Settings, tmp_path: Path) -> Settings:
    internal_secret = tmp_path / "internal.secret"
    internal_secret.write_bytes(b"i" * 32)
    pass_key = tmp_path / "pass-key.pem"
    _write_pass_key(pass_key)
    return replace(
        settings,
        max_body_bytes=16 * 1024,
        request_timeout_s=5.0,
        file_request_timeout_s=60.0,
        internal_socket=tmp_path / "knowledge.sock",
        sync_socket=tmp_path / "sync.sock",
        internal_secret_file=internal_secret,
        pass_signing_key_file=pass_key,
        sync_url="wss://sync.example.test/live",
    )


@dataclass
class FileCase:
    app: Any
    client: TestClient
    owner_token: str
    other_token: str
    owner_id: str
    other_id: str
    session_id: str

    @property
    def headers(self) -> dict[str, str]:
        return _auth(self.owner_token)


@pytest.fixture
def file_case(
    settings: Settings,
    tmp_path: Path,
    clock: FakeClock,
    mailer: Any,
) -> FileCase:
    configured = _file_settings(settings, tmp_path)
    Database(configured.data_dir / "akashic.db").migrate()
    app = create_app(
        configured,
        clock=clock,
        mailer=mailer,
        sync_client=FakeSyncClient(),
    )
    with TestClient(app, raise_server_exceptions=False) as client:
        owner_pair = _exchange(client, app, _user(app, "owner"))
        other_pair = _exchange(client, app, _user(app, "other"))
        owner_id = owner_pair.user.id
        other_id = other_pair.user.id
        with app.database.connect() as connection:
            connection.execute(
                "UPDATE users SET quota_bytes = ? WHERE id IN (?, ?)",
                (configured.default_quota_bytes, owner_id, other_id),
            )
        app.tree_service.create_vault(
            owner_id, owner_pair.device_session_id, VAULT_ID, "Personal"
        )
        app.tree_service.create_vault(
            other_id, other_pair.device_session_id, OTHER_VAULT_ID, "Other"
        )
        app.tree_service.apply_ops(
            owner_id,
            owner_pair.device_session_id,
            VAULT_ID,
            [
                TreeOp("30" * 16, "create", FILE_ID, name="file.bin", kind="file"),
                TreeOp("31" * 16, "create", HTML_ID, name="attack.html", kind="file"),
                TreeOp("32" * 16, "create", SVG_ID, name="attack.svg", kind="file"),
                TreeOp("33" * 16, "create", LARGE_ID, name="large.bin", kind="file"),
            ],
        )
        app.tree_service.apply_ops(
            other_id,
            other_pair.device_session_id,
            OTHER_VAULT_ID,
            [
                TreeOp(
                    "34" * 16,
                    "create",
                    OTHER_FILE_ID,
                    name="private.bin",
                    kind="file",
                )
            ],
        )
        yield FileCase(
            app=app,
            client=client,
            owner_token=owner_pair.access_token,
            other_token=other_pair.access_token,
            owner_id=owner_id,
            other_id=other_id,
            session_id=owner_pair.device_session_id,
        )


def _direct_upload(case: FileCase, node_id: str, data: bytes):
    digest = hashlib.sha256(data).hexdigest()
    started = case.app.files.start_upload(
        case.owner_id,
        case.session_id,
        VAULT_ID,
        node_id,
        digest,
        len(data),
        None, "aa" * 16,
    )
    assert started.upload_id is not None
    for index in started.missing:
        piece = data[index * PIECE_BYTES : (index + 1) * PIECE_BYTES]
        case.app.files.put_piece(
            case.owner_id,
            case.session_id,
            started.upload_id,
            index,
            piece,
            hashlib.sha256(piece).hexdigest(),
        )
    return case.app.files.commit_upload(
        case.owner_id, case.session_id, started.upload_id
    )


def test_file_routes_happy_paths(file_case: FileCase) -> None:
    case = file_case
    data = b"attachment bytes"
    digest = hashlib.sha256(data).hexdigest()

    storage = case.client.get("/v2/storage", headers=case.headers)
    assert storage.status_code == 200
    assert storage.json() == {
        "used_bytes": 0,
        "quota_bytes": 10 * 1024**3,
        "max_file_bytes": 268_435_456,
        "piece_bytes": PIECE_BYTES,
        "mobile_download_bytes": 20_971_520,
    }

    started = case.client.post(
        f"/v2/vaults/{VAULT_ID}/uploads",
        headers=case.headers,
        json={
            "node_id": FILE_ID,
            "sha256": digest,
            "size": len(data),
            "intent_id": "aa" * 16, "base_version_id": None,
        },
    )
    assert started.status_code == 200
    upload_id = started.json()["upload_id"]
    assert started.json() == {
        "status": "open",
        "upload_id": upload_id,
        "piece_bytes": PIECE_BYTES,
        "missing": [0],
        "result": None,
    }

    piece = case.client.put(
        f"/v2/uploads/{upload_id}/pieces/0",
        headers={
            **case.headers,
            "Content-Type": "application/octet-stream",
            "X-Piece-Sha256": digest,
        },
        content=data,
    )
    assert piece.status_code == 200 and piece.json() == {"missing": []}

    committed = case.client.post(
        f"/v2/uploads/{upload_id}/commit",
        headers=case.headers,
        json={},
    )
    assert committed.status_code == 200
    version_id = committed.json()["version_id"]
    assert committed.json()["node"]["content"] == {
        "version_id": version_id,
        "sha256": digest,
        "size": len(data),
        "seq": 1,
        "thumbnail": False,
    }
    assert committed.json()["replaced"] is None

    repeated = case.client.post(
        f"/v2/uploads/{upload_id}/commit",
        headers=case.headers,
        json={},
    )
    assert repeated.status_code == 200 and repeated.json() == committed.json()

    content = case.client.get(
        f"/v2/files/{FILE_ID}/content?version_id={version_id}",
        headers=case.headers,
    )
    assert content.status_code == 200 and content.content == data

    ranged = case.client.get(
        f"/v2/files/{FILE_ID}/content?version_id={version_id}",
        headers={**case.headers, "Range": "bytes=2-6"},
    )
    assert ranged.status_code == 206 and ranged.content == data[2:7]
    assert ranged.headers["content-range"] == f"bytes 2-6/{len(data)}"

    versions = case.client.get(
        f"/v2/files/{FILE_ID}/versions", headers=case.headers
    )
    assert versions.status_code == 200
    assert versions.json()["versions"][0] == {
        "id": version_id,
        "created_at": "2026-01-01T00:00:00Z",
        "reason": "upload",
        "size": len(data),
        "sha256": digest,
        "device_name": "Laptop",
        "author_display_name": "owner",
    }

    restored = case.client.post(
        f"/v2/files/{FILE_ID}/versions/{version_id}/restore",
        headers=case.headers,
        json={},
    )
    assert restored.status_code == 200
    assert restored.json()["node"]["content"]["sha256"] == digest
    assert restored.json()["node"]["content"]["version_id"] != version_id


def test_piece_route_accepts_4_mib_and_rejects_more(file_case: FileCase) -> None:
    case = file_case
    data = b"p" * PIECE_BYTES
    digest = hashlib.sha256(data).hexdigest()
    started = case.client.post(
        f"/v2/vaults/{VAULT_ID}/uploads",
        headers=case.headers,
        json={
            "node_id": LARGE_ID,
            "sha256": digest,
            "size": len(data),
            "intent_id": "aa" * 16, "base_version_id": None,
        },
    )
    upload_id = started.json()["upload_id"]

    accepted = case.client.put(
        f"/v2/uploads/{upload_id}/pieces/0",
        headers={
            **case.headers,
            "Content-Type": "application/octet-stream",
            "X-Piece-Sha256": digest,
        },
        content=data,
    )
    assert accepted.status_code == 200 and accepted.json() == {"missing": []}

    rejected = case.client.put(
        f"/v2/uploads/{upload_id}/pieces/0",
        headers={
            **case.headers,
            "Content-Type": "application/octet-stream",
            "X-Piece-Sha256": digest,
        },
        content=b"x" * (PIECE_BODY_LIMIT + 1),
    )
    error = _error(rejected, 413, "payload_too_large")
    assert str(PIECE_BODY_LIMIT) in error["message"]


@pytest.mark.parametrize(
    ("method", "path"),
    [
        ("GET", "/v2/storage"),
        ("POST", f"/v2/vaults/{VAULT_ID}/uploads"),
        ("POST", f"/v2/uploads/{UNKNOWN_ID}/commit"),
        ("GET", f"/v2/files/{FILE_ID}/content?version_id={UNKNOWN_ID}"),
        ("GET", f"/v2/files/{FILE_ID}/versions"),
        ("POST", f"/v2/files/{FILE_ID}/versions/{UNKNOWN_ID}/restore"),
    ],
)
def test_other_new_routes_keep_16_kib_limit(
    file_case: FileCase, method: str, path: str
) -> None:
    response = file_case.client.request(
        method,
        path,
        headers={**file_case.headers, "Content-Type": "application/json"},
        content=b"x" * (16 * 1024 + 1),
    )
    error = _error(response, 413, "payload_too_large")
    assert "16384" in error["message"]


def test_piece_route_gets_60_second_timeout(file_case: FileCase) -> None:
    middleware = file_case.app.app
    assert isinstance(middleware, TimeoutMiddleware)
    assert middleware._timeout_for(f"/v2/uploads/{UNKNOWN_ID}/pieces/0") == 60.0
    assert middleware._timeout_for(f"/v2/uploads/{UNKNOWN_ID}/commit") == 60.0
    assert middleware._timeout_for(f"/v2/files/{FILE_ID}/content") == 60.0
    assert middleware._timeout_for(
        f"/v2/files/{FILE_ID}/versions/{UNKNOWN_ID}/thumbnail"
    ) == 5.0
    assert middleware._timeout_for("/v2/storage") == 5.0


@pytest.mark.parametrize("route_shape", ["content", "version"])
def test_thumbnail_put_body_limit_is_exact(
    file_case: FileCase, route_shape: str
) -> None:
    version = _direct_upload(file_case, FILE_ID, b"thumbnail source")
    path = (
        f"/v2/files/{FILE_ID}/thumbnails/{version.node.content.sha256}"
        if route_shape == "content"
        else f"/v2/files/{FILE_ID}/versions/{version.version_id}/thumbnail"
    )
    accepted_body = b"\xff\xd8\xff" + b"x" * (THUMBNAIL_BODY_LIMIT - 3)

    accepted = file_case.client.put(
        path,
        headers={**file_case.headers, "Content-Type": "image/jpeg"},
        content=accepted_body,
    )
    rejected = file_case.client.put(
        path,
        headers={**file_case.headers, "Content-Type": "image/jpeg"},
        content=accepted_body + b"x",
    )

    assert accepted.status_code == 200 and accepted.content == b""
    error = _error(rejected, 413, "payload_too_large")
    assert str(THUMBNAIL_BODY_LIMIT) in error["message"]


@pytest.mark.parametrize("route_shape", ["content", "version"])
def test_thumbnail_get_has_download_headers(
    file_case: FileCase, route_shape: str
) -> None:
    version = _direct_upload(file_case, FILE_ID, b"thumbnail source")
    path = (
        f"/v2/files/{FILE_ID}/thumbnails/{version.node.content.sha256}"
        if route_shape == "content"
        else f"/v2/files/{FILE_ID}/versions/{version.version_id}/thumbnail"
    )

    uploaded = file_case.client.put(
        path,
        headers={**file_case.headers, "Content-Type": "image/jpeg"},
        content=JPEG,
    )
    downloaded = file_case.client.get(path, headers=file_case.headers)

    assert uploaded.status_code == 200 and uploaded.content == b""
    assert downloaded.status_code == 200 and downloaded.content == JPEG
    assert {
        name: downloaded.headers[name]
        for name in (
            "content-type",
            "content-disposition",
            "x-content-type-options",
            "cache-control",
        )
    } == {
        "content-type": "application/octet-stream",
        "content-disposition": "attachment",
        "x-content-type-options": "nosniff",
        "cache-control": "no-store",
    }


@pytest.mark.parametrize(
    ("content_type", "data"),
    [
        ("text/html", JPEG),
        ("image/jpeg", b"<html>active content</html>"),
    ],
)
@pytest.mark.parametrize("route_shape", ["content", "version"])
def test_thumbnail_invalid_type_and_bytes_map_to_validation_failed(
    file_case: FileCase,
    content_type: str,
    data: bytes,
    route_shape: str,
) -> None:
    version = _direct_upload(file_case, FILE_ID, b"thumbnail source")
    path = (
        f"/v2/files/{FILE_ID}/thumbnails/{version.node.content.sha256}"
        if route_shape == "content"
        else f"/v2/files/{FILE_ID}/versions/{version.version_id}/thumbnail"
    )
    response = file_case.client.put(
        path,
        headers={**file_case.headers, "Content-Type": content_type},
        content=data,
    )

    _error(response, 422, "validation_failed")


@pytest.mark.parametrize("route_shape", ["content", "version"])
def test_thumbnail_routes_rate_limited_and_guarded(
    file_case: FileCase, route_shape: str
) -> None:
    version = _direct_upload(file_case, FILE_ID, b"thumbnail source")
    path = (
        f"/v2/files/{FILE_ID}/thumbnails/{version.node.content.sha256}"
        if route_shape == "content"
        else f"/v2/files/{FILE_ID}/versions/{version.version_id}/thumbnail"
    )
    owner_headers = {**file_case.headers, "Content-Type": "image/jpeg"}
    other_headers = {
        **_auth(file_case.other_token),
        "Content-Type": "image/jpeg",
    }

    _error(
        file_case.client.put(path, headers={"Content-Type": "image/jpeg"}, content=JPEG),
        401,
        "auth_missing",
    )
    _error(file_case.client.get(path), 401, "auth_missing")
    _error(file_case.client.put(path, headers=other_headers, content=JPEG), 404, "not_found")
    _error(file_case.client.get(path, headers=_auth(file_case.other_token)), 404, "not_found")

    calls: list[tuple[str, int, float]] = []

    class RecordingLimiter:
        def allow(self, key: str, limit: int, window_s: float) -> bool:
            calls.append((key, limit, window_s))
            return False

    file_case.app.fastapi.state.rate_limiter = RecordingLimiter()
    put = file_case.client.put(path, headers=owner_headers, content=JPEG)
    get = file_case.client.get(path, headers=file_case.headers)

    _error(put, 429, "rate_limited")
    _error(get, 429, "rate_limited")
    sid = file_case.session_id
    assert calls == [
        (f"sync-thumbnail-put:{sid}", 120, 60),
        (f"sync-thumbnail-get:{sid}", 600, 60),
    ]


def test_version_thumbnail_routes_alias_content(file_case: FileCase) -> None:
    version = _direct_upload(file_case, FILE_ID, b"thumbnail source")
    content_path = f"/v2/files/{FILE_ID}/thumbnails/{version.node.content.sha256}"
    version_path = f"/v2/files/{FILE_ID}/versions/{version.version_id}/thumbnail"

    stored = file_case.client.put(
        content_path,
        headers={**file_case.headers, "Content-Type": "image/jpeg"},
        content=JPEG,
    )
    downloaded = file_case.client.get(version_path, headers=file_case.headers)
    repeated = file_case.client.put(
        version_path,
        headers={**file_case.headers, "Content-Type": "image/webp"},
        content=b"RIFF\x0f\x00\x00\x00WEBPthumbnail-webp",
    )

    assert stored.status_code == 200
    assert downloaded.status_code == 200 and downloaded.content == JPEG
    assert repeated.status_code == 200
    assert file_case.client.get(content_path, headers=file_case.headers).content == JPEG


def test_piece_client_disconnect_is_not_an_error(
    file_case: FileCase,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    async def disconnected(_request: Request) -> bytes:
        raise ClientDisconnect()

    monkeypatch.setattr(Request, "body", disconnected)
    caplog.set_level(logging.INFO)
    response = file_case.client.put(
        f"/v2/uploads/{UNKNOWN_ID}/pieces/0",
        headers={
            **file_case.headers,
            "Content-Type": "application/octet-stream",
            "X-Piece-Sha256": "a" * 64,
        },
        content=b"partial piece",
    )

    assert response.status_code != 500
    quiet = [
        record
        for record in caplog.records
        if record.getMessage() == "piece upload client disconnected"
    ]
    assert len(quiet) == 1
    assert quiet[0].levelno == logging.INFO
    assert quiet[0].exc_info is None
    assert not [record for record in caplog.records if record.levelno >= logging.ERROR]
    access = [
        record for record in caplog.records if record.name == "knowledge_api.access"
    ]
    assert access and access[-1].status != 500


@pytest.mark.parametrize(
    ("node_id", "data"),
    [
        (HTML_ID, b"<script>alert('active')</script>"),
        (SVG_ID, b"<svg onload=alert('active')></svg>"),
    ],
)
def test_download_headers_never_render(
    file_case: FileCase, node_id: str, data: bytes
) -> None:
    result = _direct_upload(file_case, node_id, data)
    response = file_case.client.get(
        f"/v2/files/{node_id}/content?version_id={result.version_id}",
        headers=file_case.headers,
    )
    assert response.status_code == 200 and response.content == data
    assert {
        name: response.headers[name]
        for name in (
            "content-type",
            "content-disposition",
            "x-content-type-options",
            "cache-control",
        )
    } == {
        "content-type": "application/octet-stream",
        "content-disposition": "attachment",
        "x-content-type-options": "nosniff",
        "cache-control": "no-store",
    }


def test_ranged_download_has_safe_headers(file_case: FileCase) -> None:
    data = b"ranged attachment"
    result = _direct_upload(file_case, FILE_ID, data)
    response = file_case.client.get(
        f"/v2/files/{FILE_ID}/content?version_id={result.version_id}",
        headers={**file_case.headers, "Range": "bytes=2-6"},
    )

    assert response.status_code == 206 and response.content == data[2:7]
    assert {
        name: response.headers[name]
        for name in (
            "content-type",
            "content-disposition",
            "x-content-type-options",
            "cache-control",
        )
    } == {
        "content-type": "application/octet-stream",
        "content-disposition": "attachment",
        "x-content-type-options": "nosniff",
        "cache-control": "no-store",
    }


def test_range_end_beyond_eof_is_clamped(file_case: FileCase) -> None:
    data = b"small"
    result = _direct_upload(file_case, FILE_ID, data)
    response = file_case.client.get(
        f"/v2/files/{FILE_ID}/content?version_id={result.version_id}",
        headers={**file_case.headers, "Range": "bytes=2-999"},
    )

    assert response.status_code == 206 and response.content == data[2:]
    assert response.headers["content-range"] == "bytes 2-4/5"


def test_zero_byte_download_range_behavior(file_case: FileCase) -> None:
    result = _direct_upload(file_case, FILE_ID, b"")
    url = f"/v2/files/{FILE_ID}/content?version_id={result.version_id}"

    whole = file_case.client.get(url, headers=file_case.headers)
    assert whole.status_code == 200 and whole.content == b""

    for value in ("bytes=0-0", "bytes=0-1", "bytes=1-1", "bytes=-1"):
        ranged = file_case.client.get(
            url, headers={**file_case.headers, "Range": value}
        )
        _error(ranged, 416, "range_not_satisfiable")
        assert ranged.headers["content-range"] == "bytes */0"


def test_large_download_requires_bounded_range(file_case: FileCase) -> None:
    data = b"a" * PIECE_BYTES + b"z"
    result = _direct_upload(file_case, LARGE_ID, data)
    url = f"/v2/files/{LARGE_ID}/content?version_id={result.version_id}"

    missing = file_case.client.get(url, headers=file_case.headers)
    _error(missing, 416, "range_not_satisfiable")
    assert missing.headers["content-range"] == f"bytes */{len(data)}"

    too_wide = file_case.client.get(
        url,
        headers={**file_case.headers, "Range": f"bytes=0-{PIECE_BYTES}"},
    )
    _error(too_wide, 416, "range_not_satisfiable")

    ranged = file_case.client.get(
        url,
        headers={**file_case.headers, "Range": f"bytes=0-{PIECE_BYTES - 1}"},
    )
    assert ranged.status_code == 206
    assert ranged.content == data[:PIECE_BYTES]
    assert ranged.headers["content-range"] == (
        f"bytes 0-{PIECE_BYTES - 1}/{len(data)}"
    )

    last = file_case.client.get(
        url,
        headers={
            **file_case.headers,
            "Range": f"bytes={PIECE_BYTES}-{PIECE_BYTES}",
        },
    )
    assert last.status_code == 206 and last.content == b"z"


def test_download_rejects_malformed_and_unsatisfiable_ranges(
    file_case: FileCase,
) -> None:
    result = _direct_upload(file_case, FILE_ID, b"small")
    url = f"/v2/files/{FILE_ID}/content?version_id={result.version_id}"
    for value in ("bytes=", "bytes=0-", "bytes=-1", "bytes=4-2", "bytes=0-1,3-4"):
        response = file_case.client.get(
            url, headers={**file_case.headers, "Range": value}
        )
        _error(response, 416, "range_not_satisfiable")

    past_end = file_case.client.get(
        url, headers={**file_case.headers, "Range": "bytes=5-5"}
    )
    _error(past_end, 416, "range_not_satisfiable")


def test_quota_error_names_the_owner(file_case: FileCase) -> None:
    with file_case.app.database.connect() as connection:
        connection.execute(
            "UPDATE users SET quota_bytes = 0 WHERE id = ?", (file_case.owner_id,)
        )

    response = file_case.client.post(
        f"/v2/vaults/{VAULT_ID}/uploads",
        headers=file_case.headers,
        json={
            "node_id": FILE_ID,
            "sha256": hashlib.sha256(b"x").hexdigest(),
            "size": 1,
            "intent_id": "aa" * 16, "base_version_id": None,
        },
    )
    error = _error(response, 409, "quota_exceeded")
    assert error["used_bytes"] == 0
    assert error["quota_bytes"] == 0
    assert error["owner"] == "you"


def test_file_service_exceptions_are_mapped(
    file_case: FileCase, monkeypatch: pytest.MonkeyPatch
) -> None:
    from knowledge_api.sync import files, quota

    service = file_case.app.files
    cases = [
        (
            "start_upload",
            files.FileTooLarge(123),
            "POST",
            f"/v2/vaults/{VAULT_ID}/uploads",
            {"json": {"node_id": FILE_ID, "sha256": "a" * 64, "size": 1, "intent_id": "aa" * 16, "base_version_id": None}},
            413,
            "file_too_large",
            {"max_file_bytes": 123},
        ),
        (
            "put_piece",
            files.PieceMismatch(),
            "PUT",
            f"/v2/uploads/{UNKNOWN_ID}/pieces/0",
            {
                "headers": {"Content-Type": "application/octet-stream", "X-Piece-Sha256": "a" * 64},
                "content": b"x",
            },
            422,
            "piece_mismatch",
            {},
        ),
        (
            "commit_upload",
            files.UploadMismatch(),
            "POST",
            f"/v2/uploads/{UNKNOWN_ID}/commit",
            {"json": {}},
            422,
            "upload_mismatch",
            {},
        ),
        (
            "start_upload",
            files.TooManyUploads(),
            "POST",
            f"/v2/vaults/{VAULT_ID}/uploads",
            {"json": {"node_id": FILE_ID, "sha256": "a" * 64, "size": 1, "intent_id": "aa" * 16, "base_version_id": None}},
            409,
            "too_many_uploads",
            {},
        ),
        (
            "start_upload",
            quota.QuotaExceeded(10, 20, file_case.owner_id, "owner"),
            "POST",
            f"/v2/vaults/{VAULT_ID}/uploads",
            {"json": {"node_id": FILE_ID, "sha256": "a" * 64, "size": 1, "intent_id": "aa" * 16, "base_version_id": None}},
            409,
            "quota_exceeded",
            {"used_bytes": 10, "quota_bytes": 20, "owner": "you"},
        ),
    ]

    for method_name, exception, method, path, kwargs, status, code, extras in cases:
        def fail(*_args: Any, error: Exception = exception, **_kwargs: Any) -> Any:
            raise error

        with monkeypatch.context() as patch:
            patch.setattr(service, method_name, fail)
            request_headers = {**file_case.headers, **kwargs.pop("headers", {})}
            response = file_case.client.request(
                method, path, headers=request_headers, **kwargs
            )
        error = _error(response, status, code)
        assert {key: error[key] for key in extras} == extras


def test_piece_requires_octet_stream(file_case: FileCase) -> None:
    response = file_case.client.put(
        f"/v2/uploads/{UNKNOWN_ID}/pieces/0",
        headers={
            **file_case.headers,
            "Content-Type": "text/plain",
            "X-Piece-Sha256": "a" * 64,
        },
        content=b"x",
    )
    _error(response, 415, "unsupported_media_type")


def test_piece_index_path_accepts_only_unsigned_decimal_syntax(
    file_case: FileCase, monkeypatch: pytest.MonkeyPatch
) -> None:
    received_indexes: list[int] = []

    def record_piece(
        _user_id: str,
        _session_id: str,
        _upload_id: str,
        index: int,
        _data: bytes,
        _piece_sha256: str,
    ) -> list[int]:
        received_indexes.append(index)
        return []

    monkeypatch.setattr(file_case.app.files, "put_piece", record_piece)
    headers = {
        **file_case.headers,
        "Content-Type": "application/octet-stream",
        "X-Piece-Sha256": hashlib.sha256(b"x").hexdigest(),
    }

    leading_zero = file_case.client.put(
        f"/v2/uploads/{UNKNOWN_ID}/pieces/01", headers=headers, content=b"x"
    )
    assert leading_zero.status_code == 200
    assert received_indexes == [1]

    for spelling in ("-0", "+1", "1e3"):
        response = file_case.client.put(
            f"/v2/uploads/{UNKNOWN_ID}/pieces/{spelling}",
            headers=headers,
            content=b"x",
        )
        _error(response, 422, "validation_failed")

    missing = file_case.client.put(
        f"/v2/uploads/{UNKNOWN_ID}/pieces/", headers=headers, content=b"x"
    )
    assert missing.status_code == 404
    assert received_indexes == [1]


@pytest.mark.parametrize("piece_sha256", [None, "not-a-sha256", "A" * 64])
def test_piece_requires_valid_sha256_header(
    file_case: FileCase, piece_sha256: str | None
) -> None:
    headers = {
        **file_case.headers,
        "Content-Type": "application/octet-stream",
    }
    if piece_sha256 is not None:
        headers["X-Piece-Sha256"] = piece_sha256

    response = file_case.client.put(
        f"/v2/uploads/{UNKNOWN_ID}/pieces/0",
        headers=headers,
        content=b"x",
    )
    _error(response, 422, "validation_failed")


def test_download_checks_read_permission(file_case: FileCase) -> None:
    result = _direct_upload(file_case, FILE_ID, b"private")
    foreign = file_case.client.get(
        f"/v2/files/{FILE_ID}/content?version_id={result.version_id}",
        headers=_auth(file_case.other_token),
    )
    unknown = file_case.client.get(
        f"/v2/files/{UNKNOWN_ID}/content?version_id={result.version_id}",
        headers=_auth(file_case.other_token),
    )
    assert _error(foreign, 404, "not_found")["message"] == _error(
        unknown, 404, "not_found"
    )["message"]


@pytest.mark.parametrize(
    ("method", "path", "kwargs"),
    [
        ("GET", "/v2/storage", {}),
        ("POST", f"/v2/vaults/{VAULT_ID}/uploads", {"json": {}}),
        (
            "PUT",
            f"/v2/uploads/{UNKNOWN_ID}/pieces/0",
            {
                "headers": {"Content-Type": "application/octet-stream", "X-Piece-Sha256": "a" * 64},
                "content": b"x",
            },
        ),
        ("POST", f"/v2/uploads/{UNKNOWN_ID}/commit", {"json": {}}),
        ("DELETE", f"/v2/uploads/{UNKNOWN_ID}", {}),
        ("DELETE", f"/v2/upload-intents/{UNKNOWN_ID}", {}),
        ("GET", f"/v2/files/{UNKNOWN_ID}/content?version_id={UNKNOWN_ID}", {}),
        ("GET", f"/v2/files/{UNKNOWN_ID}/versions", {}),
        ("POST", f"/v2/files/{UNKNOWN_ID}/versions/{UNKNOWN_ID}/restore", {"json": {}}),
        (
            "PUT",
            f"/v2/files/{UNKNOWN_ID}/versions/{UNKNOWN_ID}/thumbnail",
            {"headers": {"Content-Type": "image/jpeg"}, "content": JPEG},
        ),
        ("GET", f"/v2/files/{UNKNOWN_ID}/versions/{UNKNOWN_ID}/thumbnail", {}),
        (
            "PUT",
            f"/v2/files/{UNKNOWN_ID}/thumbnails/{'a' * 64}",
            {"headers": {"Content-Type": "image/jpeg"}, "content": JPEG},
        ),
        ("GET", f"/v2/files/{UNKNOWN_ID}/thumbnails/{'a' * 64}", {}),
    ],
)
def test_every_file_route_requires_authentication(
    file_case: FileCase, method: str, path: str, kwargs: dict[str, Any]
) -> None:
    response = file_case.client.request(method, path, **kwargs)
    _error(response, 401, "auth_missing")


@pytest.mark.parametrize(
    ("method", "path", "kwargs"),
    [
        ("GET", "/v2/storage", {}),
        (
            "POST",
            f"/v2/vaults/{VAULT_ID}/uploads",
            {"json": {"node_id": FILE_ID, "sha256": "a" * 64, "size": 1, "intent_id": "aa" * 16, "base_version_id": None}},
        ),
        (
            "PUT",
            f"/v2/uploads/{UNKNOWN_ID}/pieces/0",
            {
                "headers": {"Content-Type": "application/octet-stream", "X-Piece-Sha256": "a" * 64},
                "content": b"x",
            },
        ),
        ("POST", f"/v2/uploads/{UNKNOWN_ID}/commit", {"json": {}}),
        ("DELETE", f"/v2/uploads/{UNKNOWN_ID}", {}),
        ("DELETE", f"/v2/upload-intents/{UNKNOWN_ID}", {}),
        ("GET", f"/v2/files/{UNKNOWN_ID}/content?version_id={UNKNOWN_ID}", {}),
        ("POST", f"/v2/files/{UNKNOWN_ID}/versions/{UNKNOWN_ID}/restore", {"json": {}}),
        (
            "PUT",
            f"/v2/files/{UNKNOWN_ID}/versions/{UNKNOWN_ID}/thumbnail",
            {"headers": {"Content-Type": "image/jpeg"}, "content": JPEG},
        ),
        ("GET", f"/v2/files/{UNKNOWN_ID}/versions/{UNKNOWN_ID}/thumbnail", {}),
        (
            "PUT",
            f"/v2/files/{UNKNOWN_ID}/thumbnails/{'a' * 64}",
            {"headers": {"Content-Type": "image/jpeg"}, "content": JPEG},
        ),
        ("GET", f"/v2/files/{UNKNOWN_ID}/thumbnails/{'a' * 64}", {}),
    ],
)
def test_file_route_rate_limits_return_429(
    file_case: FileCase,
    method: str,
    path: str,
    kwargs: dict[str, Any],
) -> None:
    class RefusingLimiter:
        def allow(self, _key: str, _limit: int, _window_s: float) -> bool:
            return False

    file_case.app.fastapi.state.rate_limiter = RefusingLimiter()
    headers = {**file_case.headers, **kwargs.pop("headers", {})}
    response = file_case.client.request(method, path, headers=headers, **kwargs)
    _error(response, 429, "rate_limited")
    assert response.headers["retry-after"] == "60"


def test_file_rate_limit_policies_use_exact_per_session_values(
    file_case: FileCase,
) -> None:
    calls: list[tuple[str, int, float]] = []

    class RecordingLimiter:
        def allow(self, key: str, limit: int, window_s: float) -> bool:
            calls.append((key, limit, window_s))
            return True

    file_case.app.fastapi.state.rate_limiter = RecordingLimiter()
    requests = [
        ("GET", "/v2/storage", {}),
        (
            "POST",
            f"/v2/vaults/{VAULT_ID}/uploads",
            {"json": {"node_id": FILE_ID, "sha256": "a" * 64, "size": 1, "intent_id": "aa" * 16, "base_version_id": None}},
        ),
        (
            "PUT",
            f"/v2/uploads/{UNKNOWN_ID}/pieces/0",
            {
                "headers": {"Content-Type": "application/octet-stream", "X-Piece-Sha256": "a" * 64},
                "content": b"x",
            },
        ),
        ("POST", f"/v2/uploads/{UNKNOWN_ID}/commit", {"json": {}}),
        ("DELETE", f"/v2/uploads/{UNKNOWN_ID}", {}),
        ("DELETE", f"/v2/upload-intents/{UNKNOWN_ID}", {}),
        ("GET", f"/v2/files/{UNKNOWN_ID}/content?version_id={UNKNOWN_ID}", {}),
        ("POST", f"/v2/files/{UNKNOWN_ID}/versions/{UNKNOWN_ID}/restore", {"json": {}}),
        (
            "PUT",
            f"/v2/files/{UNKNOWN_ID}/versions/{UNKNOWN_ID}/thumbnail",
            {"headers": {"Content-Type": "image/jpeg"}, "content": JPEG},
        ),
        ("GET", f"/v2/files/{UNKNOWN_ID}/versions/{UNKNOWN_ID}/thumbnail", {}),
        (
            "PUT",
            f"/v2/files/{UNKNOWN_ID}/thumbnails/{'a' * 64}",
            {"headers": {"Content-Type": "image/jpeg"}, "content": JPEG},
        ),
        ("GET", f"/v2/files/{UNKNOWN_ID}/thumbnails/{'a' * 64}", {}),
    ]
    for method, path, kwargs in requests:
        headers = {**file_case.headers, **kwargs.pop("headers", {})}
        file_case.client.request(method, path, headers=headers, **kwargs)

    sid = file_case.session_id
    assert calls == [
        (f"sync-storage:{sid}", 60, 60),
        (f"sync-upload-start:{sid}", 120, 60),
        (f"sync-piece:{sid}", 600, 60),
        (f"sync-commit:{sid}", 120, 60),
        (f"sync-commit:{sid}", 120, 60),
        (f"sync-commit:{sid}", 120, 60),
        (f"sync-content:{sid}", 600, 60),
        (f"sync-file-restore:{sid}", 30, 60),
        (f"sync-thumbnail-put:{sid}", 120, 60),
        (f"sync-thumbnail-get:{sid}", 600, 60),
        (f"sync-thumbnail-put:{sid}", 120, 60),
        (f"sync-thumbnail-get:{sid}", 600, 60),
    ]


def test_cancel_route_releases_reservation_and_conceals_foreign_upload(file_case):
    case = file_case
    request = {"node_id": FILE_ID, "sha256": "a" * 64, "size": 3,
               "base_version_id": None, "intent_id": "bb" * 16}
    response = case.client.post(f"/v2/vaults/{VAULT_ID}/uploads", headers=case.headers, json=request)
    assert response.status_code == 200
    upload_id = response.json()["upload_id"]
    path = f"/v2/uploads/{upload_id}"
    _error(case.client.delete(path, headers=_auth(case.other_token)), 404, "not_found")
    assert case.app.files.storage(case.owner_id).used_bytes == 3
    for _ in range(2):
        cancelled = case.client.delete(path, headers=case.headers)
        assert cancelled.status_code == 204 and cancelled.content == b""
    assert case.app.files.storage(case.owner_id).used_bytes == 0


def test_cancel_intent_route_tombstones_unknown_and_refuses_late_start(file_case):
    case = file_case
    intent = "ab" * 16
    path = f"/v2/upload-intents/{intent}"
    for _ in range(2):
        response = case.client.delete(path, headers=case.headers)
        assert response.status_code == 204 and response.content == b""
    response = case.client.post(
        f"/v2/vaults/{VAULT_ID}/uploads", headers=case.headers,
        json={"node_id": FILE_ID, "sha256": hashlib.sha256(b"x").hexdigest(),
              "size": 1, "intent_id": intent, "base_version_id": None},
    )
    _error(response, 409, "upload_mismatch")
    with case.app.database.connect() as connection:
        assert connection.execute("SELECT count(*) FROM uploads").fetchone()[0] == 0
        assert connection.execute("SELECT count(*) FROM versions").fetchone()[0] == 0


@pytest.mark.parametrize("intent", ["x", "A" * 32, "a" * 33])
def test_cancel_intent_route_validates_intent_id(file_case, intent):
    response = file_case.client.delete(f"/v2/upload-intents/{intent}", headers=file_case.headers)
    _error(response, 422, "validation_failed")
