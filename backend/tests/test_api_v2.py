from __future__ import annotations

import base64
import hashlib
import io
import json
import logging
from dataclasses import replace

import pytest
from fastapi import Depends
from fastapi.testclient import TestClient

from knowledge_api.accounts.models import Role, User
from knowledge_api.app import create_app
from knowledge_api.config import ConfigError, Settings
from knowledge_api.db import Database
from knowledge_api.guards import WEB_SESSION_COOKIE, web_admin, web_owner, web_session
from knowledge_api.logs import JsonFormatter
from knowledge_api.schemas import (
    CapabilitiesV2,
    ConnectionTestResponse,
    DevicesResponse,
    ErrorEnvelope,
    MeResponse,
    TokenResponse,
)

from .conftest import FakeClock
from .test_accounts import insert_user

VERIFIER = "v" * 43
NONCE = "v2-nonce-ABCDEFGH"


def _challenge(verifier: str = VERIFIER) -> str:
    return base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip("=")


def _user(app, name: str = "alex") -> User:
    return insert_user(app.database, app.clock, name, email=f"{name}@example.com")


def _code(app, user: User) -> str:
    cookie = app.session_service.start_flow(
        client="obsidian",
        purpose="sign_in",
        code_challenge=_challenge(),
        client_state="s" * 16,
        device_name="Laptop",
        platform="linux",
        link_user_id=None,
        invite_id=None,
    )
    flow = app.session_service.get_flow(cookie)
    assert flow is not None
    code = app.session_service.complete_flow(flow, user)
    assert code is not None
    return code


def _exchange(client: TestClient, app, user: User | None = None) -> TokenResponse:
    user = user or _user(app)
    response = client.post(
        "/v2/auth/token",
        json={
            "grant_type": "authorization_code",
            "code": _code(app, user),
            "code_verifier": VERIFIER,
            "device_name": "Laptop",
            "platform": "linux",
        },
    )
    assert response.status_code == 200, response.text
    return TokenResponse.model_validate(response.json())


def _auth(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


def _error(response, status: int, code: str) -> dict:
    assert response.status_code == status, response.text
    envelope = ErrorEnvelope.model_validate(response.json())
    assert envelope.error.code == code
    assert envelope.error.request_id == response.headers["x-request-id"]
    return response.json()["error"]


def test_authorization_code_exchange_and_account_routes(client: TestClient, app) -> None:
    pair = _exchange(client, app)
    assert pair.expires_in == 900
    assert pair.user.email == "alex@example.com"

    capabilities_response = client.get("/v2/capabilities", headers=_auth(pair.access_token))
    assert capabilities_response.status_code == 200
    capabilities = CapabilitiesV2.model_validate(capabilities_response.json())
    assert capabilities.api.version == 2
    assert [(item.id, item.version) for item in capabilities.capabilities] == [
        ("connection-test", 1),
        ("accounts", 1),
    ]
    assert capabilities.auth.device_session_id == pair.device_session_id
    assert capabilities.auth.user == pair.user

    me = MeResponse.model_validate(client.get("/v2/me", headers=_auth(pair.access_token)).json())
    assert me.user == pair.user and me.device.current
    devices = DevicesResponse.model_validate(client.get("/v2/devices", headers=_auth(pair.access_token)).json())
    assert [device.id for device in devices.devices] == [pair.device_session_id]
    assert devices.devices[0].current

    round_trip = client.post(
        "/v2/connection-test", headers=_auth(pair.access_token), json={"nonce": NONCE}
    )
    assert round_trip.status_code == 200
    connection = ConnectionTestResponse.model_validate(round_trip.json())
    assert connection.nonce == NONCE
    assert connection.server_time == "2026-01-01T00:00:00.000Z"


def test_refresh_rotates_and_http_retry_returns_the_same_pair(client: TestClient, app) -> None:
    original = _exchange(client, app)
    first = client.post(
        "/v2/auth/token",
        json={"grant_type": "refresh_token", "refresh_token": original.refresh_token},
    )
    again = client.post(
        "/v2/auth/token",
        json={"grant_type": "refresh_token", "refresh_token": original.refresh_token},
    )
    assert first.status_code == again.status_code == 200
    assert first.json() == again.json()
    assert first.json()["access_token"] != original.access_token


def test_invalid_grant_is_fixed_and_never_echoes_credentials(client: TestClient) -> None:
    submitted = "ZZZZZ-ZZZZZ"
    verifier = "secret-verifier-that-must-never-be-echoed-123456"
    response = client.post(
        "/v2/auth/token",
        json={
            "grant_type": "authorization_code",
            "code": submitted,
            "code_verifier": verifier,
            "device_name": "Laptop",
            "platform": "linux",
        },
    )
    error = _error(response, 400, "invalid_grant")
    assert error["message"] == "Authorization grant is invalid or expired"
    assert submitted not in response.text and verifier not in response.text


def test_v2_validation_never_echoes_unknown_grant_or_property(client: TestClient) -> None:
    unknown_grant = "krt_review_secret"
    invalid_grant = client.post(
        "/v2/auth/token",
        json={"grant_type": unknown_grant},
    )
    grant_error = _error(invalid_grant, 422, "validation_failed")
    assert grant_error["details"] == [{"loc": ["grant_type"], "msg": "Invalid value"}]
    assert unknown_grant not in invalid_grant.text

    unknown_property = "krt_review_extra_secret"
    extra_field = client.post(
        "/v2/auth/token",
        json={
            "grant_type": "refresh_token",
            "refresh_token": "invalid",
            unknown_property: "not-for-logs",
        },
    )
    field_error = _error(extra_field, 422, "validation_failed")
    assert field_error["details"] == [{"loc": ["body"], "msg": "Unexpected field"}]
    assert unknown_property not in extra_field.text


def test_device_auth_precedes_version_and_body_parsing(client: TestClient) -> None:
    response = client.post(
        "/v2/connection-test",
        headers={"Content-Type": "application/json", "X-Knowledge-Api-Version": "99"},
        content=b"{not-json",
    )
    _error(response, 401, "auth_missing")


def test_device_auth_distinguishes_invalid_and_revoked(client: TestClient, app) -> None:
    unknown = "kat_" + "0" * 16 + "_" + "A" * 43
    _error(client.get("/v2/me", headers=_auth(unknown)), 401, "auth_invalid")

    pair = _exchange(client, app)
    app.session_service.sign_out(pair.device_session_id)
    response = client.get("/v2/me", headers=_auth(pair.access_token))
    error = _error(response, 401, "session_revoked")
    assert error["message"] == "Device session has been revoked"
    assert pair.access_token not in response.text


def test_expired_access_token_is_invalid(client: TestClient, app) -> None:
    pair = _exchange(client, app)
    app.clock.advance(900)
    _error(client.get("/v2/me", headers=_auth(pair.access_token)), 401, "auth_invalid")


def test_non_active_user_revokes_device_auth(client: TestClient, app) -> None:
    pair = _exchange(client, app)
    with app.database.connect() as connection:
        connection.execute("UPDATE users SET status = 'suspended' WHERE id = ?", (pair.user.id,))
    _error(client.get("/v2/me", headers=_auth(pair.access_token)), 401, "session_revoked")


def test_authenticated_version_check_reports_both_supported_versions(client: TestClient, app) -> None:
    pair = _exchange(client, app)
    response = client.get(
        "/v2/me",
        headers={**_auth(pair.access_token), "X-Knowledge-Api-Version": "3"},
    )
    error = _error(response, 400, "unsupported_api_version")
    assert error["supported_versions"] == [1, 2]


def test_every_v2_json_body_requires_json_content_type(client: TestClient, app) -> None:
    pair = _exchange(client, app)
    response = client.post(
        "/v2/connection-test",
        headers={**_auth(pair.access_token), "Content-Type": "text/plain"},
        content='{"nonce":"' + NONCE + '"}',
    )
    _error(response, 415, "unsupported_media_type")


def test_sign_out_revokes_the_current_device(client: TestClient, app) -> None:
    pair = _exchange(client, app)
    response = client.post("/v2/auth/sign-out", headers=_auth(pair.access_token))
    assert response.status_code == 200 and response.json() == {"signed_out": True}
    _error(client.get("/v2/me", headers=_auth(pair.access_token)), 401, "session_revoked")


def test_deleting_another_users_device_matches_nonexistent(client: TestClient, app) -> None:
    alex = _exchange(client, app, _user(app, "alex"))
    blair = _exchange(client, app, _user(app, "blair"))
    other = client.delete(f"/v2/devices/{blair.device_session_id}", headers=_auth(alex.access_token))
    missing = client.delete("/v2/devices/00000000000000000000000000000000", headers=_auth(alex.access_token))
    other_error = _error(other, 404, "not_found")
    missing_error = _error(missing, 404, "not_found")
    other_error.pop("request_id")
    missing_error.pop("request_id")
    assert other_error == missing_error
    assert app.session_service.authenticate(blair.access_token) is not None


def test_token_endpoint_rate_limits_before_parsing_and_uses_configured_header(
    settings: Settings, mailer
) -> None:
    configured = replace(settings, client_ip_header="CF-Connecting-IP")
    clock = FakeClock()
    Database(configured.data_dir / "akashic.db").migrate()
    app = create_app(configured, clock=clock, mailer=mailer)
    with TestClient(app, raise_server_exceptions=False) as client:
        for _ in range(10):
            response = client.post(
                "/v2/auth/token",
                headers={"CF-Connecting-IP": " 203.0.113.5 ", "Content-Type": "application/json"},
                content=b"{bad-json",
            )
            _error(response, 422, "validation_failed")
        limited = client.post(
            "/v2/auth/token",
            headers={"CF-Connecting-IP": "203.0.113.5", "Content-Type": "text/plain"},
            content="not json",
        )
        _error(limited, 429, "rate_limited")
        assert limited.headers["retry-after"].isdigit()
        assert client.post(
            "/v2/auth/token",
            headers={"CF-Connecting-IP": "203.0.113.6"},
            json={"grant_type": "refresh_token", "refresh_token": "bad"},
        ).status_code == 400


def test_client_header_key_is_truncated_to_64_characters(settings: Settings, mailer) -> None:
    configured = replace(settings, client_ip_header="X-Client-IP")
    Database(configured.data_dir / "akashic.db").migrate()
    app = create_app(configured, clock=FakeClock(), mailer=mailer)
    prefix = "x" * 64
    with TestClient(app, raise_server_exceptions=False) as client:
        for _ in range(10):
            client.post(
                "/v2/auth/token",
                headers={"X-Client-IP": prefix + "first"},
                json={"grant_type": "refresh_token", "refresh_token": "bad"},
            )
        response = client.post(
            "/v2/auth/token",
            headers={"X-Client-IP": prefix + "second"},
            json={"grant_type": "refresh_token", "refresh_token": "bad"},
        )
    _error(response, 429, "rate_limited")


def test_access_log_formatter_emits_session_id_without_account_credentials(
    client: TestClient, app
) -> None:
    pair = _exchange(client, app)
    output = io.StringIO()
    handler = logging.StreamHandler(output)
    handler.setFormatter(JsonFormatter())
    access_logger = logging.getLogger("knowledge_api.access")
    previous_level = access_logger.level
    access_logger.setLevel(logging.INFO)
    access_logger.addHandler(handler)
    try:
        response = client.get("/v2/me?refresh_token=not-logged", headers=_auth(pair.access_token))
    finally:
        access_logger.removeHandler(handler)
        access_logger.setLevel(previous_level)

    emitted = output.getvalue().strip().splitlines()
    assert len(emitted) == 1
    payload = json.loads(emitted[0])
    assert payload["session_id"] == pair.device_session_id
    assert "token_id" not in payload
    assert payload["request_id"] == response.headers["x-request-id"]
    assert payload["path"] == "/v2/me"
    assert "kat_" not in emitted[0] and "krt_" not in emitted[0] and "not-logged" not in emitted[0]


def test_wired_services_are_app_singletons(app) -> None:
    assert app.fastapi.state.session_service is app.session_service
    assert app.fastapi.state.account_service is app.account_service
    assert app.fastapi.state.rate_limiter is app.rate_limiter
    assert app.fastapi.state.clock is app.clock


def test_create_app_does_not_migrate(settings: Settings, tmp_path) -> None:
    data_dir = tmp_path / "unmigrated"
    app = create_app(replace(settings, data_dir=data_dir))
    assert app.database.path == data_dir / "akashic.db"
    assert not app.database.path.exists()


def test_web_session_redirect_and_role_guards_are_indistinguishable_from_404(app) -> None:
    @app.fastapi.get("/__web", dependencies=[Depends(web_session)])
    def web_route() -> dict[str, bool]:
        return {"ok": True}

    @app.fastapi.get("/__admin", dependencies=[Depends(web_admin)])
    def admin_route() -> dict[str, bool]:
        return {"ok": True}

    @app.fastapi.get("/__owner", dependencies=[Depends(web_owner)])
    def owner_route() -> dict[str, bool]:
        return {"ok": True}

    member = _user(app, "member")
    member_cookie, _ = app.session_service.start_web_session(member.id)
    owner = insert_user(
        app.database,
        app.clock,
        "owner",
        email="owner@example.com",
        role=Role.OWNER,
    )
    owner_cookie, _ = app.session_service.start_web_session(owner.id)

    with TestClient(app, raise_server_exceptions=False) as client:
        redirect = client.get("/__web", follow_redirects=False)
        assert redirect.status_code == 303
        assert redirect.headers["location"] == "/auth/start?client=web"

        member_headers = {"Cookie": f"{WEB_SESSION_COOKIE}={member_cookie}"}
        assert client.get("/__web", headers=member_headers).status_code == 200
        denied = client.get("/__admin", headers=member_headers)
        missing = client.get("/__does-not-exist")
        assert denied.status_code == missing.status_code == 404
        denied_error = denied.json()["error"]
        missing_error = missing.json()["error"]
        denied_error.pop("request_id")
        missing_error.pop("request_id")
        assert denied_error == missing_error

        owner_headers = {"Cookie": f"{WEB_SESSION_COOKIE}={owner_cookie}"}
        assert client.get("/__admin", headers=owner_headers).status_code == 200
        assert client.get("/__owner", headers=owner_headers).status_code == 200


@pytest.mark.parametrize("contents", [None, b"short"])
def test_create_app_fails_closed_without_a_valid_secret_key(
    settings: Settings, tmp_path, contents: bytes | None
) -> None:
    path = tmp_path / "invalid-secret"
    if contents is not None:
        path.write_bytes(contents)
    with pytest.raises(ConfigError):
        create_app(replace(settings, secret_key_file=path))
