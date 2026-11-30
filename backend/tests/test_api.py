"""HTTP behaviour of the v1 API: auth, versioning, contract shapes, limits, safe errors."""

from __future__ import annotations

import asyncio
import json
import logging
import re

import pytest
from fastapi.testclient import TestClient

from knowledge_api.app import create_app
from knowledge_api.config import Settings
from knowledge_api.schemas import CapabilitiesResponse, ConnectionTestResponse, ErrorEnvelope
from knowledge_api.tokens import revoke_token

from .conftest import auth

NONCE = "n0nce-ABCDEFGHIJKLMNOP"
RID = re.compile(r"^req_[0-9a-f]{32}$")


def assert_error(resp, status: int, code: str) -> dict:
    assert resp.status_code == status, resp.text
    assert resp.headers["content-type"].startswith("application/json")
    body = ErrorEnvelope.model_validate(resp.json()).error
    assert body.code == code
    assert body.request_id == resp.headers["x-request-id"]
    return resp.json()["error"]


def test_healthz_is_unauthenticated_and_generic(client: TestClient) -> None:
    resp = client.get("/healthz")
    assert resp.status_code == 200
    assert resp.json() == {"status": "ok"}  # no version, instance or config details
    assert RID.match(resp.headers["x-request-id"])
    assert resp.headers["cache-control"] == "no-store"
    assert "server" not in resp.headers


def test_capabilities_success(client: TestClient, token: str) -> None:
    resp = client.get("/v1/capabilities", headers=auth(token))
    assert resp.status_code == 200
    caps = CapabilitiesResponse.model_validate(resp.json())
    assert caps.service.name == "knowledge-api"
    assert caps.service.instance == "test-instance"
    assert caps.api.version == 1 and 1 in caps.api.supported_versions
    assert {c.id for c in caps.capabilities} == {"connection-test", "plugin-updates"}
    assert caps.auth.token_name == "test-device"
    assert token not in resp.text


@pytest.mark.parametrize("path,method", [("/v1/capabilities", "GET"), ("/v1/connection-test", "POST")])
def test_missing_token_is_401(client: TestClient, path: str, method: str) -> None:
    resp = client.request(method, path, json={"nonce": NONCE})
    assert_error(resp, 401, "auth_missing")
    assert resp.headers["www-authenticate"].startswith("Bearer")


@pytest.mark.parametrize(
    "header",
    [
        "Bearer kapi_000000000000_" + "A" * 43,  # well-formed, unknown id
        "Bearer not-a-token",
        "Basic dXNlcjpwYXNz",
        "Bearer ",
        "Bearer",
    ],
)
def test_invalid_token_is_401(client: TestClient, token: str, header: str) -> None:
    resp = client.get("/v1/capabilities", headers={"Authorization": header})
    err = assert_error(resp, 401, "auth_invalid")
    assert "kapi_" not in err["message"]


def test_wrong_secret_for_known_id_is_401(client: TestClient, token: str) -> None:
    tampered = token[:-1] + ("A" if token[-1] != "A" else "B")
    assert_error(client.get("/v1/capabilities", headers=auth(tampered)), 401, "auth_invalid")


def test_revocation_takes_effect_without_restart(client: TestClient, token: str, tokens_file) -> None:
    assert client.get("/v1/capabilities", headers=auth(token)).status_code == 200
    revoke_token(tokens_file, token.split("_")[1])
    assert_error(client.get("/v1/capabilities", headers=auth(token)), 401, "auth_invalid")


def test_corrupt_token_store_fails_closed_with_503(client: TestClient, token: str, tokens_file) -> None:
    tokens_file.write_text("{ not json")
    err = assert_error(client.get("/v1/capabilities", headers=auth(token)), 503, "auth_unavailable")
    assert "json" not in err["message"].lower()  # internals stay in the server log


def test_missing_token_file_rejects_everything(settings: Settings) -> None:
    with TestClient(create_app(settings)) as c:
        assert_error(c.get("/v1/capabilities", headers=auth("kapi_000000000000_" + "A" * 43)), 401, "auth_invalid")


def test_connection_test_round_trip(client: TestClient, token: str) -> None:
    resp = client.post("/v1/connection-test", headers=auth(token), json={"nonce": NONCE})
    assert resp.status_code == 200
    body = ConnectionTestResponse.model_validate(resp.json())
    assert body.nonce == NONCE
    assert body.request_id == resp.headers["x-request-id"]
    assert re.match(r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$", body.server_time)
    assert token not in resp.text and "Bearer" not in resp.text


def test_connection_test_persists_nothing(client: TestClient, token: str, tokens_file) -> None:
    before = sorted(p.name for p in tokens_file.parent.iterdir())
    content = tokens_file.read_bytes()
    client.post("/v1/connection-test", headers=auth(token), json={"nonce": NONCE})
    assert sorted(p.name for p in tokens_file.parent.iterdir()) == before
    assert tokens_file.read_bytes() == content


@pytest.mark.parametrize(
    "payload",
    [{}, {"nonce": "short"}, {"nonce": "x" * 129}, {"nonce": "has spaces in it!!"}, {"nonce": NONCE, "extra": 1}],
)
def test_connection_test_validation_does_not_echo_input(client: TestClient, token: str, payload: dict) -> None:
    resp = client.post("/v1/connection-test", headers=auth(token), json=payload)
    err = assert_error(resp, 422, "validation_failed")
    assert err["details"]
    if payload.get("nonce"):
        assert payload["nonce"] not in resp.text


def test_connection_test_rejects_malformed_json(client: TestClient, token: str) -> None:
    resp = client.post(
        "/v1/connection-test", headers={**auth(token), "Content-Type": "application/json"}, content=b"{nope"
    )
    assert_error(resp, 422, "validation_failed")


def test_unauthenticated_malformed_body_gets_401_not_422(client: TestClient) -> None:
    resp = client.post("/v1/connection-test", headers={"Content-Type": "application/json"}, content=b"{nope")
    assert_error(resp, 401, "auth_missing")


def test_connection_test_requires_json_content_type(client: TestClient, token: str) -> None:
    resp = client.post(
        "/v1/connection-test", headers={**auth(token), "Content-Type": "text/plain"}, content=json.dumps({"nonce": NONCE})
    )
    assert_error(resp, 415, "unsupported_media_type")


def test_body_limit_by_content_length(client: TestClient, token: str) -> None:
    resp = client.post("/v1/connection-test", headers=auth(token), json={"nonce": "a" * 2000})
    assert_error(resp, 413, "payload_too_large")


def test_body_limit_when_streamed_without_length(client: TestClient, token: str) -> None:
    def chunks():
        yield b'{"nonce": "'
        for _ in range(20):
            yield b"a" * 100
        yield b'"}'

    resp = client.post(
        "/v1/connection-test", headers={**auth(token), "Content-Type": "application/json"}, content=chunks()
    )
    assert_error(resp, 413, "payload_too_large")


@pytest.mark.parametrize("value", ["2", "0", "abc", "1.5"])
def test_unsupported_client_api_version(client: TestClient, token: str, value: str) -> None:
    resp = client.get("/v1/capabilities", headers={**auth(token), "X-Knowledge-Api-Version": value})
    err = assert_error(resp, 400, "unsupported_api_version")
    assert err["supported_versions"] == [1]


def test_supported_client_api_version_header(client: TestClient, token: str) -> None:
    resp = client.get("/v1/capabilities", headers={**auth(token), "X-Knowledge-Api-Version": "1"})
    assert resp.status_code == 200


def test_version_check_never_runs_before_auth(client: TestClient) -> None:
    resp = client.get("/v1/capabilities", headers={"X-Knowledge-Api-Version": "99"})
    assert_error(resp, 401, "auth_missing")


def test_unknown_route_and_method(client: TestClient, token: str) -> None:
    assert_error(client.get("/nope"), 404, "not_found")
    assert_error(client.get("/v2/capabilities", headers=auth(token)), 404, "not_found")
    assert_error(client.delete("/healthz"), 405, "method_not_allowed")


def test_docs_disabled_by_default(client: TestClient) -> None:
    for path in ("/docs", "/openapi.json", "/redoc"):
        assert client.get(path).status_code == 404


def test_request_timeout_returns_503(settings: Settings, token: str) -> None:
    app = create_app(Settings(tokens_file=settings.tokens_file, request_timeout_s=0.2))

    @app.fastapi.get("/__slow")
    async def slow() -> dict:
        await asyncio.sleep(5)
        return {}

    with TestClient(app) as c:
        assert_error(c.get("/__slow"), 503, "request_timeout")


def test_unhandled_exception_is_safe_500(settings: Settings, caplog) -> None:
    app = create_app(settings)

    @app.fastapi.get("/__boom")
    async def boom() -> dict:
        raise RuntimeError("secret-internal-detail")

    with TestClient(app, raise_server_exceptions=False) as c:
        resp = c.get("/__boom")
    err = assert_error(resp, 500, "internal_error")
    assert "secret-internal-detail" not in resp.text
    assert err["message"] == "Internal server error"


def test_access_log_has_request_id_and_token_id_but_no_secrets(client: TestClient, token: str, caplog) -> None:
    caplog.set_level(logging.INFO, logger="knowledge_api.access")
    resp = client.post(
        "/v1/connection-test?secret=querystring", headers=auth(token), json={"nonce": NONCE}
    )
    records = [r for r in caplog.records if r.name == "knowledge_api.access"]
    assert len(records) == 1
    rec = records[0]
    assert rec.request_id == resp.headers["x-request-id"]
    assert rec.token_id == token.split("_")[1]
    assert rec.path == "/v1/connection-test" and rec.status == 200
    text = " ".join(str(v) for v in vars(rec).values())
    assert token not in text and "querystring" not in text and NONCE not in text
