"""In-process OIDC provider used by the network-isolated OIDC tests."""

from __future__ import annotations

import base64
import json
import time
from collections.abc import Mapping
from datetime import timedelta
from typing import Any
from urllib.parse import parse_qs

import httpx2
from joserfc import jwt
from joserfc.jwk import OctKey, RSAKey

from tests.conftest import FakeClock


_PRIMARY_KEY = RSAKey.generate_key(
    2048,
    parameters={"kid": "primary", "use": "sig", "alg": "RS256"},
)
_OTHER_KEY = RSAKey.generate_key(
    2048,
    parameters={"kid": "other", "use": "sig", "alg": "RS256"},
)
_RS384_KEY = RSAKey.generate_key(
    2048,
    parameters={"kid": "rs384", "use": "sig", "alg": "RS384"},
)


def _encoded_json(value: object) -> str:
    raw = json.dumps(value, separators=(",", ":")).encode()
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


class FakeOidcProvider:
    issuer = "https://issuer.example/tenant"
    authorization_endpoint = "https://issuer.example/authorize"
    token_endpoint = "https://issuer.example/token"
    jwks_uri = "https://issuer.example/jwks"
    client_id = "test-client"
    client_secret = "never-log-this-client-secret-value"

    def __init__(self, clock: FakeClock) -> None:
        self.clock = clock
        self.discovery_count = 0
        self.jwks_count = 0
        self.token_count = 0
        self.requests: list[httpx2.Request] = []
        self.discovery_overrides: dict[str, Any] = {}
        self.omitted_discovery_fields: set[str] = set()
        self.claim_overrides: dict[str, Any] = {}
        self.omitted_claims: set[str] = set()
        self.signing_key = _PRIMARY_KEY
        self.signing_alg = "RS256"
        self.signing_kid = "primary"
        self.jwks_documents: list[dict[str, Any]] = [self.default_jwks]
        self.response_status = 200
        self.response_body: bytes | None = None
        self.delays: dict[str, float] = {}

    @property
    def default_jwks(self) -> dict[str, Any]:
        return {"keys": [_PRIMARY_KEY.as_dict(private=False)]}

    @property
    def other_jwks(self) -> dict[str, Any]:
        return {"keys": [_OTHER_KEY.as_dict(private=False)]}

    @property
    def rs384_jwks(self) -> dict[str, Any]:
        return {"keys": [_RS384_KEY.as_dict(private=False)]}

    def discovery(self) -> dict[str, Any]:
        document = {
            "issuer": self.issuer,
            "authorization_endpoint": self.authorization_endpoint,
            "token_endpoint": self.token_endpoint,
            "jwks_uri": self.jwks_uri,
            "id_token_signing_alg_values_supported": ["RS256", "HS256", "none"],
            "token_endpoint_auth_methods_supported": [
                "client_secret_basic",
                "client_secret_post",
            ],
        }
        document.update(self.discovery_overrides)
        for name in self.omitted_discovery_fields:
            document.pop(name, None)
        return document

    def claims(self) -> dict[str, Any]:
        now = self.clock.now()
        claims = {
            "iss": self.issuer,
            "sub": "subject-123",
            "aud": self.client_id,
            "exp": int((now + timedelta(minutes=5)).timestamp()),
            "nbf": int((now - timedelta(seconds=1)).timestamp()),
            "nonce": "expected-nonce",
            "email": " Person@Example.COM ",
            "email_verified": True,
            "name": "Example Person",
        }
        claims.update(self.claim_overrides)
        for name in self.omitted_claims:
            claims.pop(name, None)
        return claims

    def id_token(self) -> str:
        claims = self.claims()
        header = {"alg": self.signing_alg, "kid": self.signing_kid}
        if self.signing_alg == "none":
            return f"{_encoded_json(header)}.{_encoded_json(claims)}."
        return jwt.encode(
            header,
            claims,
            self.signing_key,
            algorithms=[self.signing_alg],
        )

    def handler(self, request: httpx2.Request) -> httpx2.Response:
        self.requests.append(request)
        path = request.url.path
        delay = self.delays.get(path)
        if delay is not None:
            time.sleep(delay)
        if path == "/tenant/.well-known/openid-configuration":
            self.discovery_count += 1
            return self._response(self.discovery())
        if path == "/jwks":
            self.jwks_count += 1
            index = min(self.jwks_count - 1, len(self.jwks_documents) - 1)
            return self._response(self.jwks_documents[index])
        if path == "/token":
            self.token_count += 1
            return self._response({"id_token": self.id_token()})
        return httpx2.Response(404, json={"error": "not_found"})

    def _response(self, value: Mapping[str, Any]) -> httpx2.Response:
        if self.response_body is not None:
            return httpx2.Response(self.response_status, content=self.response_body)
        return httpx2.Response(self.response_status, json=value)

    def client(self) -> httpx2.Client:
        return httpx2.Client(transport=httpx2.MockTransport(self.handler))

    def use_other_signing_key(self) -> None:
        self.signing_key = _OTHER_KEY
        self.signing_kid = "other"

    def use_symmetric_signing_key(self, *, include_jwk_alg: bool) -> None:
        self.signing_key = OctKey.import_key(self.client_secret)
        self.signing_alg = "HS256"
        self.signing_kid = "symmetric"
        jwk = self.signing_key.as_dict(private=False)
        jwk.update({"kid": self.signing_kid, "use": "sig"})
        if include_jwk_alg:
            jwk["alg"] = self.signing_alg
        self.jwks_documents = [{"keys": [jwk]}]

    def use_rs384_signing_key(self) -> None:
        self.signing_key = _RS384_KEY
        self.signing_alg = "RS384"
        self.signing_kid = "rs384"
        self.jwks_documents = [self.rs384_jwks]

    def token_form(self) -> dict[str, list[str]]:
        request = next(
            request for request in reversed(self.requests) if request.url.path == "/token"
        )
        return parse_qs(request.content.decode(), keep_blank_values=True)

    def token_request(self) -> httpx2.Request:
        return next(
            request for request in reversed(self.requests) if request.url.path == "/token"
        )
