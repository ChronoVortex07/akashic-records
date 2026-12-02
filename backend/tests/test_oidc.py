from __future__ import annotations

import base64
import json
import logging
import traceback
from collections.abc import Iterator
from datetime import timedelta
from pathlib import Path
from urllib.parse import parse_qs, quote_plus, urlsplit

import httpx2
import pytest

from knowledge_api.accounts.models import VerifiedIdentity
from knowledge_api.accounts.oidc import (
    OidcError,
    OidcProvider,
    OidcRegistry,
    load_providers,
)
from knowledge_api.config import ConfigError
from tests.conftest import FakeClock
from tests.fake_oidc import FakeOidcProvider


class _StreamingBody(httpx2.SyncByteStream):
    def __init__(self, body: bytes) -> None:
        self._body = body

    def __iter__(self) -> Iterator[bytes]:
        midpoint = len(self._body) // 2
        yield self._body[:midpoint]
        yield self._body[midpoint:]


def _provider(fake: FakeOidcProvider, *, name: str = "google") -> OidcProvider:
    return OidcProvider(
        name=name,
        display_name="Google" if name == "google" else "Company login",
        issuer=fake.issuer,
        client_id=fake.client_id,
        client_secret=fake.client_secret,
        trusted_for_linking=name == "google",
        scopes=("openid", "email", "profile"),
    )


def _registry(fake: FakeOidcProvider) -> OidcRegistry:
    return OidcRegistry([_provider(fake)], fake.client(), fake.clock)


def _complete(
    registry: OidcRegistry,
    provider: OidcProvider,
    *,
    nonce: str = "expected-nonce",
) -> VerifiedIdentity:
    return registry.complete(
        provider,
        code="authorization-code-value",
        code_verifier="pkce-verifier-value",
        nonce=nonce,
        redirect_uri="https://app.example/auth/callback",
    )


def _write_provider_file(
    tmp_path: Path,
    overrides: dict[str, object] | None = None,
) -> tuple[Path, str]:
    secret = "provider-secret-must-never-leak"
    secret_file = tmp_path / "client-secret"
    secret_file.write_text(secret + "\n")
    entry: dict[str, object] = {
        "name": "google",
        "display_name": "Google",
        "issuer": "https://accounts.example.com",
        "client_id": "client-id",
        "client_secret_file": str(secret_file),
    }
    if overrides:
        entry.update(overrides)
    path = tmp_path / "providers.json"
    path.write_text(json.dumps([entry]))
    return path, secret


def _assert_exception_is_sanitized(
    exception: BaseException,
    sentinel: str,
    records: list[logging.LogRecord],
) -> None:
    assert sentinel not in str(exception)
    assert sentinel not in repr(exception)
    assert exception.__cause__ is None
    assert exception.__context__ is None
    assert sentinel not in "".join(traceback.format_exception(exception))
    for record in records:
        assert sentinel not in record.getMessage()
        assert sentinel not in repr(record.args)


def test_load_providers_reads_secret_and_applies_google_defaults(tmp_path: Path) -> None:
    path, secret = _write_provider_file(tmp_path)

    providers = load_providers(path)

    assert providers == [
        OidcProvider(
            name="google",
            display_name="Google",
            issuer="https://accounts.example.com",
            client_id="client-id",
            client_secret=secret,
            trusted_for_linking=True,
            scopes=("openid", "email", "profile"),
        )
    ]
    assert secret not in repr(providers[0])
    assert secret not in str(providers[0])


def test_generic_provider_defaults_to_untrusted(tmp_path: Path) -> None:
    path, _ = _write_provider_file(
        tmp_path,
        {"name": "company", "display_name": "Company login"},
    )

    provider = load_providers(path)[0]

    assert provider.trusted_for_linking is False


@pytest.mark.parametrize(
    "overrides",
    [
        {"name": ""},
        {"name": "UPPER"},
        {"name": "a" * 33},
        {"display_name": ""},
        {"issuer": "http://issuer.example"},
        {"issuer": "https://issuer.example/"},
        {"issuer": "https://user:pass@issuer.example"},
        {"issuer": "https://issuer.example?variant=1"},
        {"client_id": ""},
        {"client_secret_file": ""},
        {"trusted_for_linking": "true"},
        {"scopes": "openid email"},
        {"scopes": ["email", "profile"]},
        {"scopes": ["openid", ""]},
    ],
)
def test_load_providers_validates_every_field(
    tmp_path: Path,
    overrides: dict[str, object],
) -> None:
    path, secret = _write_provider_file(tmp_path, overrides)

    with pytest.raises(ConfigError) as caught:
        load_providers(path)

    assert secret not in str(caught.value)


def test_load_providers_rejects_duplicate_names_and_unreadable_secret(
    tmp_path: Path,
) -> None:
    path, secret = _write_provider_file(tmp_path)
    entry = json.loads(path.read_text())[0]
    path.write_text(json.dumps([entry, entry]))
    with pytest.raises(ConfigError, match="unique") as caught:
        load_providers(path)
    assert secret not in str(caught.value)

    entry["name"] = "other"
    entry["client_secret_file"] = str(tmp_path / "missing")
    path.write_text(json.dumps([entry]))
    with pytest.raises(ConfigError, match="secret") as caught:
        load_providers(path)
    assert secret not in str(caught.value)


def test_load_providers_rejects_malformed_document_without_echoing_it(
    tmp_path: Path,
) -> None:
    secret = "secret-inside-malformed-json"
    path = tmp_path / "providers.json"
    path.write_text('[{"client_secret": "' + secret + '",]')

    with pytest.raises(ConfigError) as caught:
        load_providers(path)

    assert secret not in str(caught.value)


def test_load_providers_sanitizes_undecodable_secret_failure(
    tmp_path: Path,
    caplog: pytest.LogCaptureFixture,
) -> None:
    sentinel = "sentinel-secret-file-credential"
    secret_file = tmp_path / "client-secret"
    secret_file.write_bytes(b"\xff" + sentinel.encode())
    providers_file = tmp_path / "providers.json"
    providers_file.write_text(
        json.dumps(
            [
                {
                    "name": "google",
                    "display_name": "Google",
                    "issuer": "https://accounts.example.com",
                    "client_id": "client-id",
                    "client_secret_file": str(secret_file),
                }
            ]
        )
    )
    caplog.set_level(logging.DEBUG, logger="knowledge_api.accounts.oidc")

    with pytest.raises(ConfigError) as caught:
        load_providers(providers_file)

    _assert_exception_is_sanitized(caught.value, sentinel, caplog.records)


def test_registry_lookup_names_and_authorization_url() -> None:
    clock = FakeClock()
    fake = FakeOidcProvider(clock)
    company = _provider(fake, name="company")
    registry = OidcRegistry([_provider(fake), company], fake.client(), clock)

    assert registry.get("google") == _provider(fake)
    assert registry.get("missing") is None
    assert registry.names() == [("google", "Google"), ("company", "Company login")]

    url = registry.authorization_url(
        company,
        state="state with / punctuation",
        nonce="nonce+value",
        code_challenge="challenge=value",
        redirect_uri="https://app.example/callback?source=oidc",
    )
    parsed = urlsplit(url)
    query = parse_qs(parsed.query)
    assert f"{parsed.scheme}://{parsed.netloc}{parsed.path}" == fake.authorization_endpoint
    assert query == {
        "response_type": ["code"],
        "client_id": [fake.client_id],
        "redirect_uri": ["https://app.example/callback?source=oidc"],
        "scope": ["openid email profile"],
        "state": ["state with / punctuation"],
        "nonce": ["nonce+value"],
        "code_challenge": ["challenge=value"],
        "code_challenge_method": ["S256"],
    }


def test_complete_happy_path_returns_verified_google_identity() -> None:
    fake = FakeOidcProvider(FakeClock())
    provider = _provider(fake)
    registry = OidcRegistry([provider], fake.client(), fake.clock)

    identity = _complete(registry, provider)

    assert identity == VerifiedIdentity(
        provider="google",
        subject="subject-123",
        email="person@example.com",
        email_verified=True,
        display_name="Example Person",
        trusted_for_linking=True,
    )
    assert fake.token_form() == {
        "grant_type": ["authorization_code"],
        "code": ["authorization-code-value"],
        "redirect_uri": ["https://app.example/auth/callback"],
        "code_verifier": ["pkce-verifier-value"],
        "client_id": [fake.client_id],
    }
    authorization = fake.token_request().headers["authorization"]
    assert authorization.startswith("Basic ")
    assert base64.b64decode(authorization.removeprefix("Basic ")).decode() == (
        f"{fake.client_id}:{fake.client_secret}"
    )


def test_generic_identity_uses_namespaced_provider_and_is_untrusted() -> None:
    fake = FakeOidcProvider(FakeClock())
    provider = _provider(fake, name="company")
    registry = OidcRegistry([provider], fake.client(), fake.clock)

    identity = _complete(registry, provider)

    assert identity.provider == "oidc:company"
    assert identity.trusted_for_linking is False


@pytest.mark.parametrize(
    ("claim", "value"),
    [
        ("iss", "https://attacker.example"),
        ("aud", "different-client"),
        ("aud", ["different-client", "another-client"]),
        ("azp", "different-client"),
        ("nonce", "wrong-nonce"),
    ],
)
def test_complete_rejects_wrong_bound_claims(claim: str, value: object) -> None:
    fake = FakeOidcProvider(FakeClock())
    fake.claim_overrides[claim] = value
    provider = _provider(fake)

    with pytest.raises(OidcError, match="^Sign-in with Google failed$"):
        _complete(OidcRegistry([provider], fake.client(), fake.clock), provider)


def test_audience_list_containing_client_id_is_accepted() -> None:
    fake = FakeOidcProvider(FakeClock())
    fake.claim_overrides["aud"] = ["another-audience", fake.client_id]
    provider = _provider(fake)

    assert _complete(
        OidcRegistry([provider], fake.client(), fake.clock), provider
    ).subject == "subject-123"


@pytest.mark.parametrize(
    ("claim", "value"),
    [
        ("exp", 0),
        ("nbf", 4_102_444_800),
    ],
)
def test_complete_rejects_invalid_token_time(claim: str, value: int) -> None:
    fake = FakeOidcProvider(FakeClock())
    fake.claim_overrides[claim] = value
    provider = _provider(fake)

    with pytest.raises(OidcError):
        _complete(OidcRegistry([provider], fake.client(), fake.clock), provider)


def test_token_time_checks_have_sixty_second_leeway() -> None:
    fake = FakeOidcProvider(FakeClock())
    now = fake.clock.now()
    fake.claim_overrides.update(
        {
            "exp": int((now - timedelta(seconds=59)).timestamp()),
            "nbf": int((now + timedelta(seconds=60)).timestamp()),
        }
    )
    provider = _provider(fake)

    assert _complete(
        OidcRegistry([provider], fake.client(), fake.clock), provider
    ).subject == "subject-123"


def test_complete_rejects_bad_signature() -> None:
    fake = FakeOidcProvider(FakeClock())
    fake.use_other_signing_key()
    fake.signing_kid = "primary"
    provider = _provider(fake)

    with pytest.raises(OidcError):
        _complete(OidcRegistry([provider], fake.client(), fake.clock), provider)


def test_complete_rejects_none_algorithm() -> None:
    fake = FakeOidcProvider(FakeClock())
    fake.signing_alg = "none"
    fake.signing_kid = "symmetric"
    provider = _provider(fake)

    with pytest.raises(OidcError):
        _complete(OidcRegistry([provider], fake.client(), fake.clock), provider)


@pytest.mark.parametrize("include_jwk_alg", [True, False])
def test_complete_rejects_hs256_with_matching_published_key(
    include_jwk_alg: bool,
) -> None:
    fake = FakeOidcProvider(FakeClock())
    fake.use_symmetric_signing_key(include_jwk_alg=include_jwk_alg)
    provider = _provider(fake)

    with pytest.raises(OidcError):
        _complete(OidcRegistry([provider], fake.client(), fake.clock), provider)


def test_complete_rejects_valid_signature_with_algorithm_missing_from_discovery(
) -> None:
    fake = FakeOidcProvider(FakeClock())
    fake.use_rs384_signing_key()
    fake.discovery_overrides["id_token_signing_alg_values_supported"] = ["RS256"]
    provider = _provider(fake)

    with pytest.raises(OidcError):
        _complete(OidcRegistry([provider], fake.client(), fake.clock), provider)


def test_unknown_kid_triggers_exactly_one_jwks_refetch() -> None:
    fake = FakeOidcProvider(FakeClock())
    fake.use_other_signing_key()
    fake.jwks_documents = [fake.default_jwks, fake.other_jwks]
    provider = _provider(fake)

    identity = _complete(OidcRegistry([provider], fake.client(), fake.clock), provider)

    assert identity.subject == "subject-123"
    assert fake.jwks_count == 2


def test_still_unknown_kid_is_refetched_only_once() -> None:
    fake = FakeOidcProvider(FakeClock())
    fake.signing_kid = "not-present"
    provider = _provider(fake)

    with pytest.raises(OidcError):
        _complete(OidcRegistry([provider], fake.client(), fake.clock), provider)

    assert fake.jwks_count == 2


def test_discovery_and_jwks_are_cached_for_one_hour() -> None:
    fake = FakeOidcProvider(FakeClock())
    provider = _provider(fake)
    registry = OidcRegistry([provider], fake.client(), fake.clock)

    _complete(registry, provider)
    _complete(registry, provider)
    assert (fake.discovery_count, fake.jwks_count) == (1, 1)

    fake.clock.advance(3600)
    _complete(registry, provider)
    assert (fake.discovery_count, fake.jwks_count) == (2, 2)


def test_discovery_defaults_algorithm_to_rs256_when_absent() -> None:
    fake = FakeOidcProvider(FakeClock())
    fake.omitted_discovery_fields.add("id_token_signing_alg_values_supported")
    provider = _provider(fake)

    assert _complete(
        OidcRegistry([provider], fake.client(), fake.clock), provider
    ).subject == "subject-123"


@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("issuer", "https://issuer.example/other"),
        ("authorization_endpoint", "http://issuer.example/authorize"),
        ("token_endpoint", "http://issuer.example/token"),
        ("jwks_uri", "http://issuer.example/jwks"),
        ("id_token_signing_alg_values_supported", ["HS256", "none"]),
    ],
)
def test_invalid_discovery_document_is_rejected(field: str, value: object) -> None:
    fake = FakeOidcProvider(FakeClock())
    fake.discovery_overrides[field] = value
    provider = _provider(fake)

    with pytest.raises(OidcError):
        _complete(OidcRegistry([provider], fake.client(), fake.clock), provider)


def test_client_secret_post_is_used_only_when_it_is_the_only_method() -> None:
    fake = FakeOidcProvider(FakeClock())
    fake.discovery_overrides["token_endpoint_auth_methods_supported"] = [
        "client_secret_post"
    ]
    provider = _provider(fake)

    _complete(OidcRegistry([provider], fake.client(), fake.clock), provider)

    assert fake.token_form()["client_secret"] == [fake.client_secret]
    assert "authorization" not in fake.token_request().headers


def test_client_secret_basic_uses_oauth_form_encoding() -> None:
    fake = FakeOidcProvider(FakeClock())
    fake.client_id = "client id:with/slash"
    fake.client_secret = "secret:with + punctuation"
    provider = _provider(fake)

    _complete(OidcRegistry([provider], fake.client(), fake.clock), provider)

    authorization = fake.token_request().headers["authorization"]
    assert base64.b64decode(authorization.removeprefix("Basic ")).decode() == (
        f"{quote_plus(fake.client_id)}:{quote_plus(fake.client_secret)}"
    )


def test_oidc_requests_do_not_follow_redirects_from_injected_client() -> None:
    fake = FakeOidcProvider(FakeClock())
    requests: list[httpx2.Request] = []

    def redirecting_handler(request: httpx2.Request) -> httpx2.Response:
        requests.append(request)
        if request.url.path == "/tenant/.well-known/openid-configuration":
            return httpx2.Response(
                302,
                headers={"location": "https://issuer.example/redirect-target"},
            )
        return httpx2.Response(200, json=fake.discovery())

    http = httpx2.Client(
        transport=httpx2.MockTransport(redirecting_handler),
        follow_redirects=True,
    )
    provider = _provider(fake)
    registry = OidcRegistry([provider], http, fake.clock)

    with pytest.raises(OidcError):
        registry.authorization_url(
            provider,
            state="state",
            nonce="nonce",
            code_challenge="challenge",
            redirect_uri="https://app.example/callback",
        )

    assert len(requests) == 1


@pytest.mark.parametrize("email_verified", [True, "true"])
def test_email_verified_accepts_only_explicit_true_values(
    email_verified: object,
) -> None:
    fake = FakeOidcProvider(FakeClock())
    fake.claim_overrides["email_verified"] = email_verified
    provider = _provider(fake)

    identity = _complete(OidcRegistry([provider], fake.client(), fake.clock), provider)

    assert identity.email_verified is True


@pytest.mark.parametrize("email_verified", [False, "True", 1, None])
def test_email_verified_rejects_other_truthy_values(email_verified: object) -> None:
    fake = FakeOidcProvider(FakeClock())
    fake.claim_overrides["email_verified"] = email_verified
    provider = _provider(fake)

    identity = _complete(OidcRegistry([provider], fake.client(), fake.clock), provider)

    assert identity.email_verified is False


def test_invalid_email_becomes_none_and_unverified() -> None:
    fake = FakeOidcProvider(FakeClock())
    fake.claim_overrides.update({"email": "not-an-email", "email_verified": True})
    provider = _provider(fake)

    identity = _complete(OidcRegistry([provider], fake.client(), fake.clock), provider)

    assert identity.email is None
    assert identity.email_verified is False


@pytest.mark.parametrize("status", [400, 500])
def test_non_success_http_response_is_generic(status: int) -> None:
    fake = FakeOidcProvider(FakeClock())
    fake.response_status = status
    provider = _provider(fake)

    with pytest.raises(OidcError, match="^Sign-in with Google failed$"):
        _complete(OidcRegistry([provider], fake.client(), fake.clock), provider)


def test_non_json_http_response_is_rejected() -> None:
    fake = FakeOidcProvider(FakeClock())
    fake.response_body = b"not-json"
    provider = _provider(fake)

    with pytest.raises(OidcError):
        _complete(OidcRegistry([provider], fake.client(), fake.clock), provider)


@pytest.mark.parametrize("declared_length", [True, False])
def test_authorization_url_rejects_oversize_valid_discovery(
    declared_length: bool,
) -> None:
    fake = FakeOidcProvider(FakeClock())
    document = {**fake.discovery(), "padding": "x" * (1024 * 1024)}
    body = json.dumps(document).encode()
    assert len(body) > 1024 * 1024

    def handler(request: httpx2.Request) -> httpx2.Response:
        if declared_length:
            response = httpx2.Response(200, content=body)
            assert response.headers["content-length"] == str(len(body))
            return response
        response = httpx2.Response(200, stream=_StreamingBody(body))
        assert "content-length" not in response.headers
        return response

    provider = _provider(fake)
    registry = OidcRegistry(
        [provider],
        httpx2.Client(transport=httpx2.MockTransport(handler)),
        fake.clock,
    )

    with pytest.raises(OidcError):
        registry.authorization_url(
            provider,
            state="state",
            nonce="nonce",
            code_challenge="challenge",
            redirect_uri="https://app.example/callback",
        )


def test_all_oidc_http_requests_share_one_eight_second_budget() -> None:
    fake = FakeOidcProvider(FakeClock())
    provider = _provider(fake)

    _complete(OidcRegistry([provider], fake.client(), fake.clock), provider)

    assert fake.requests
    timeouts = [request.extensions["timeout"]["read"] for request in fake.requests]
    assert all(0 < timeout <= 8.0 for timeout in timeouts)
    assert timeouts == sorted(timeouts, reverse=True)
    for request, timeout in zip(fake.requests, timeouts, strict=True):
        assert request.extensions["timeout"] == {
            "connect": timeout,
            "read": timeout,
            "write": timeout,
            "pool": timeout,
        }


def test_oidc_total_budget_exhaustion_is_a_safe_error() -> None:
    fake = FakeOidcProvider(FakeClock())
    provider = _provider(fake)
    elapsed = 0.0

    def monotonic() -> float:
        return elapsed

    def handler(request: httpx2.Request) -> httpx2.Response:
        nonlocal elapsed
        elapsed += 3.0
        return fake.handler(request)

    registry = OidcRegistry(
        [provider],
        httpx2.Client(transport=httpx2.MockTransport(handler)),
        fake.clock,
        monotonic=monotonic,
    )

    with pytest.raises(OidcError):
        _complete(registry, provider)

    assert [request.extensions["timeout"]["read"] for request in fake.requests] == [
        8.0,
        5.0,
        2.0,
    ]


def test_failures_log_only_safe_metadata(
    caplog: pytest.LogCaptureFixture,
) -> None:
    fake = FakeOidcProvider(FakeClock())
    fake.claim_overrides["nonce"] = "token-nonce-must-not-leak"
    provider = _provider(fake)
    caplog.set_level(logging.DEBUG, logger="knowledge_api.accounts.oidc")

    with pytest.raises(OidcError):
        _complete(OidcRegistry([provider], fake.client(), fake.clock), provider)

    log = caplog.text
    assert "google" in log
    for sensitive in (
        fake.client_secret,
        "authorization-code-value",
        "pkce-verifier-value",
        "token-nonce-must-not-leak",
        fake.id_token(),
    ):
        assert sensitive not in log


def test_transport_failure_is_sanitized_at_public_boundary(
    caplog: pytest.LogCaptureFixture,
) -> None:
    sentinel = "sentinel-transport-credential"
    fake = FakeOidcProvider(FakeClock())

    def handler(request: httpx2.Request) -> httpx2.Response:
        raise RuntimeError(sentinel)

    provider = _provider(fake)
    registry = OidcRegistry(
        [provider],
        httpx2.Client(transport=httpx2.MockTransport(handler)),
        fake.clock,
    )
    caplog.set_level(logging.DEBUG, logger="knowledge_api.accounts.oidc")

    with pytest.raises(OidcError) as caught:
        registry.authorization_url(
            provider,
            state="state",
            nonce="nonce",
            code_challenge="challenge",
            redirect_uri="https://app.example/callback",
        )

    _assert_exception_is_sanitized(caught.value, sentinel, caplog.records)
