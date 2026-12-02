"""OIDC provider configuration and strict Authorization Code completion."""

from __future__ import annotations

import base64
import hmac
import json
import logging
import math
import re
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any
from urllib.parse import quote_plus, urlencode, urlsplit

import httpx2
from joserfc import jwt
from joserfc.jwk import KeySet

from knowledge_api.clock import Clock
from knowledge_api.config import ConfigError

from .email import normalize_email
from .models import VerifiedIdentity

_PROVIDER_NAME = re.compile(r"^[a-z0-9-]{1,32}$")
_PROVIDER_FIELDS = {
    "name",
    "display_name",
    "issuer",
    "client_id",
    "client_secret_file",
    "trusted_for_linking",
    "scopes",
}
_DEFAULT_SCOPES = ("openid", "email", "profile")
_CACHE_LIFETIME = timedelta(hours=1)
_HTTP_TIMEOUT_SECONDS = 8.0
_MAX_RESPONSE_BYTES = 1024 * 1024
_CLOCK_SKEW_SECONDS = 60
_log = logging.getLogger("knowledge_api.accounts.oidc")


class OidcError(RuntimeError):
    """A safe, user-facing OIDC failure."""


class _OidcFailure(Exception):
    """An internal failure carrying only a safe diagnostic category."""


@dataclass(frozen=True)
class OidcProvider:
    name: str
    display_name: str
    issuer: str
    client_id: str
    client_secret: str = field(repr=False)
    trusted_for_linking: bool
    scopes: tuple[str, ...] = _DEFAULT_SCOPES


@dataclass(frozen=True)
class _Discovery:
    authorization_endpoint: str
    token_endpoint: str
    jwks_uri: str
    algorithms: tuple[str, ...]
    token_auth_methods: tuple[str, ...]


@dataclass(frozen=True)
class _CachedDiscovery:
    fetched_at: datetime
    value: _Discovery


@dataclass(frozen=True)
class _CachedJwks:
    fetched_at: datetime
    value: dict[str, Any]


@dataclass(frozen=True)
class _Budget:
    deadline: float
    monotonic: Callable[[], float] = field(repr=False)

    def remaining(self) -> float:
        remaining = self.deadline - self.monotonic()
        if remaining <= 0:
            raise _OidcFailure("OIDC request budget exhausted")
        return remaining


def _config_problem(index: int, detail: str) -> ConfigError:
    return ConfigError(f"OIDC provider {index + 1} {detail}")


def _https_url(value: object, *, issuer: bool = False) -> bool:
    if not isinstance(value, str) or not value or any(c.isspace() for c in value):
        return False
    if issuer and value.endswith("/"):
        return False
    try:
        parsed = urlsplit(value)
        parsed.port
    except ValueError:
        return False
    if (
        parsed.scheme != "https"
        or parsed.hostname is None
        or parsed.username is not None
        or parsed.password is not None
        or parsed.fragment
    ):
        return False
    if issuer and (parsed.query or not parsed.netloc):
        return False
    return True


def load_providers(path: Path) -> list[OidcProvider]:
    """Load and fully validate the JSON provider list and its secret files."""

    try:
        raw_document = path.read_text()
        document = json.loads(raw_document)
    except (OSError, UnicodeError, json.JSONDecodeError) as failure:
        failure_type = type(failure).__name__
        public_error = ConfigError("OIDC providers file could not be read")
    else:
        failure_type = None
        public_error = None
    if public_error is not None:
        _log.debug("OIDC providers file read failed (%s)", failure_type)
        raise public_error from None
    if not isinstance(document, list):
        raise ConfigError("OIDC providers file must contain a JSON list")

    providers: list[OidcProvider] = []
    names: set[str] = set()
    for index, item in enumerate(document):
        if not isinstance(item, dict):
            raise _config_problem(index, "must be a JSON object")
        if any(not isinstance(key, str) for key in item) or set(item) - _PROVIDER_FIELDS:
            raise _config_problem(index, "contains an unknown field")

        name = item.get("name")
        if not isinstance(name, str) or _PROVIDER_NAME.fullmatch(name) is None:
            raise _config_problem(index, "has an invalid name")
        if name in names:
            raise _config_problem(index, "names must be unique")
        names.add(name)

        display_name = item.get("display_name")
        if not isinstance(display_name, str) or not display_name.strip():
            raise _config_problem(index, "has an invalid display_name")

        issuer = item.get("issuer")
        if not _https_url(issuer, issuer=True):
            raise _config_problem(index, "has an invalid issuer")

        client_id = item.get("client_id")
        if not isinstance(client_id, str) or not client_id.strip():
            raise _config_problem(index, "has an invalid client_id")

        secret_path_value = item.get("client_secret_file")
        if not isinstance(secret_path_value, str) or not secret_path_value:
            raise _config_problem(index, "has an invalid client secret file")
        try:
            client_secret = Path(secret_path_value).read_text().strip()
        except (OSError, UnicodeError) as failure:
            failure_type = type(failure).__name__
            public_error = _config_problem(
                index, "client secret file could not be read"
            )
        else:
            failure_type = None
            public_error = None
        if public_error is not None:
            _log.debug("OIDC client secret file read failed (%s)", failure_type)
            raise public_error from None
        if not client_secret:
            raise _config_problem(index, "client secret file is empty")

        trusted = item.get("trusted_for_linking", name == "google")
        if not isinstance(trusted, bool):
            raise _config_problem(index, "has an invalid trusted_for_linking value")

        scopes_value = item.get("scopes", list(_DEFAULT_SCOPES))
        if (
            not isinstance(scopes_value, list)
            or any(not isinstance(scope, str) or not scope for scope in scopes_value)
            or "openid" not in scopes_value
        ):
            raise _config_problem(index, "has invalid scopes (openid is required)")

        providers.append(
            OidcProvider(
                name=name,
                display_name=display_name,
                issuer=issuer,
                client_id=client_id,
                client_secret=client_secret,
                trusted_for_linking=trusted,
                scopes=tuple(scopes_value),
            )
        )
    return providers


class OidcRegistry:
    def __init__(
        self,
        providers: list[OidcProvider],
        http: httpx2.Client,
        clock: Clock,
        *,
        monotonic: Callable[[], float] = time.monotonic,
    ) -> None:
        self._providers = list(providers)
        self._by_name = {provider.name: provider for provider in providers}
        self._http = http
        self._clock = clock
        self._monotonic = monotonic
        self._discovery_cache: dict[str, _CachedDiscovery] = {}
        self._jwks_cache: dict[str, _CachedJwks] = {}

    def get(self, name: str) -> OidcProvider | None:
        return self._by_name.get(name)

    def names(self) -> list[tuple[str, str]]:
        return [
            (provider.name, provider.display_name) for provider in self._providers
        ]

    def authorization_url(
        self,
        provider: OidcProvider,
        *,
        state: str,
        nonce: str,
        code_challenge: str,
        redirect_uri: str,
        deadline: float | None = None,
    ) -> str:
        budget = self._budget(deadline)
        try:
            discovery = self._discovery(provider, budget)
            query = urlencode(
                {
                    "response_type": "code",
                    "client_id": provider.client_id,
                    "redirect_uri": redirect_uri,
                    "scope": " ".join(provider.scopes),
                    "state": state,
                    "nonce": nonce,
                    "code_challenge": code_challenge,
                    "code_challenge_method": "S256",
                }
            )
            separator = "&" if "?" in discovery.authorization_endpoint else "?"
            authorization_url = (
                f"{discovery.authorization_endpoint}{separator}{query}"
            )
            budget.remaining()
        except Exception as failure:
            public_error = self._public_error(
                provider, "authorization", failure
            )
        else:
            return authorization_url
        raise public_error from None

    def complete(
        self,
        provider: OidcProvider,
        *,
        code: str,
        code_verifier: str,
        nonce: str,
        redirect_uri: str,
        deadline: float | None = None,
    ) -> VerifiedIdentity:
        budget = self._budget(deadline)
        try:
            discovery = self._discovery(provider, budget)
            form = {
                "grant_type": "authorization_code",
                "code": code,
                "redirect_uri": redirect_uri,
                "code_verifier": code_verifier,
                "client_id": provider.client_id,
            }
            credentials = (
                f"{quote_plus(provider.client_id)}:{quote_plus(provider.client_secret)}"
            ).encode()
            headers: dict[str, str] | None = {
                "Authorization": "Basic "
                + base64.b64encode(credentials).decode("ascii")
            }
            if (
                discovery.token_auth_methods
                and set(discovery.token_auth_methods) == {"client_secret_post"}
            ):
                form["client_secret"] = provider.client_secret
                headers = None
            token_document = self._request_json(
                "POST",
                discovery.token_endpoint,
                data=form,
                headers=headers,
                budget=budget,
            )
            id_token = token_document.get("id_token")
            if not isinstance(id_token, str) or not id_token:
                raise _OidcFailure("token response has no ID token")

            header = self._unverified_header(id_token)
            algorithm = header.get("alg")
            if (
                not isinstance(algorithm, str)
                or algorithm not in discovery.algorithms
                or algorithm.lower() == "none"
                or algorithm.upper().startswith("HS")
            ):
                raise _OidcFailure("ID token algorithm is not allowed")
            kid = header.get("kid")
            if kid is not None and not isinstance(kid, str):
                raise _OidcFailure("ID token key ID is invalid")

            jwks = self._jwks(provider, discovery, budget)
            if isinstance(kid, str) and not self._contains_kid(jwks, kid):
                jwks = self._jwks(provider, discovery, budget, force=True)
            try:
                key_set = KeySet.import_key_set(jwks)
                decoded = jwt.decode(
                    id_token,
                    key_set,
                    algorithms=discovery.algorithms,
                )
            except Exception as exc:
                raise _OidcFailure("ID token signature verification failed") from exc
            claims = decoded.claims
            if not isinstance(claims, dict):
                raise _OidcFailure("ID token claims are invalid")
            identity = self._identity(provider, claims, nonce)
            budget.remaining()
        except Exception as failure:
            public_error = self._public_error(provider, "completion", failure)
        else:
            return identity
        raise public_error from None

    def _public_error(
        self,
        provider: OidcProvider,
        operation: str,
        failure: Exception,
    ) -> OidcError:
        _log.debug(
            "OIDC %s failed for provider %s (%s)",
            operation,
            provider.name,
            type(failure).__name__,
        )
        return OidcError(f"Sign-in with {provider.display_name} failed")

    def _budget(self, deadline: float | None) -> _Budget:
        own_deadline = self._monotonic() + _HTTP_TIMEOUT_SECONDS
        if deadline is not None and math.isfinite(deadline):
            own_deadline = min(own_deadline, deadline)
        return _Budget(own_deadline, self._monotonic)

    def _discovery(self, provider: OidcProvider, budget: _Budget) -> _Discovery:
        budget.remaining()
        now = self._clock.now()
        cached = self._discovery_cache.get(provider.name)
        if cached is not None and cached.fetched_at + _CACHE_LIFETIME > now:
            return cached.value

        document = self._request_json(
            "GET",
            f"{provider.issuer}/.well-known/openid-configuration",
            budget=budget,
        )
        if document.get("issuer") != provider.issuer:
            raise _OidcFailure("discovery issuer does not match")
        endpoints: dict[str, str] = {}
        for name in ("authorization_endpoint", "token_endpoint", "jwks_uri"):
            value = document.get(name)
            if not _https_url(value):
                raise _OidcFailure(f"discovery {name} is invalid")
            endpoints[name] = value

        algorithms_value = document.get(
            "id_token_signing_alg_values_supported", ["RS256"]
        )
        if not isinstance(algorithms_value, list) or any(
            not isinstance(algorithm, str) for algorithm in algorithms_value
        ):
            raise _OidcFailure("discovery algorithms are invalid")
        algorithms = tuple(
            dict.fromkeys(
                algorithm
                for algorithm in algorithms_value
                if algorithm.lower() != "none"
                and not algorithm.upper().startswith("HS")
            )
        )
        if not algorithms:
            raise _OidcFailure("discovery has no safe signing algorithm")

        methods_value = document.get("token_endpoint_auth_methods_supported", [])
        if not isinstance(methods_value, list) or any(
            not isinstance(method, str) for method in methods_value
        ):
            raise _OidcFailure("discovery token authentication methods are invalid")
        discovery = _Discovery(
            authorization_endpoint=endpoints["authorization_endpoint"],
            token_endpoint=endpoints["token_endpoint"],
            jwks_uri=endpoints["jwks_uri"],
            algorithms=algorithms,
            token_auth_methods=tuple(methods_value),
        )
        self._discovery_cache[provider.name] = _CachedDiscovery(now, discovery)
        return discovery

    def _jwks(
        self,
        provider: OidcProvider,
        discovery: _Discovery,
        budget: _Budget,
        *,
        force: bool = False,
    ) -> dict[str, Any]:
        now = self._clock.now()
        cached = self._jwks_cache.get(provider.name)
        if (
            not force
            and cached is not None
            and cached.fetched_at + _CACHE_LIFETIME > now
        ):
            return cached.value
        document = self._request_json("GET", discovery.jwks_uri, budget=budget)
        keys = document.get("keys")
        if not isinstance(keys, list):
            raise _OidcFailure("JWKS is invalid")
        self._jwks_cache[provider.name] = _CachedJwks(now, document)
        return document

    def _request_json(
        self,
        method: str,
        url: str,
        *,
        data: dict[str, str] | None = None,
        headers: dict[str, str] | None = None,
        budget: _Budget,
    ) -> dict[str, Any]:
        try:
            timeout = budget.remaining()
            with self._http.stream(
                method,
                url,
                data=data,
                headers=headers,
                timeout=timeout,
                follow_redirects=False,
            ) as response:
                if not 200 <= response.status_code < 300:
                    raise _OidcFailure("OIDC endpoint returned an error")
                content_length = response.headers.get("content-length")
                if content_length is not None:
                    try:
                        if int(content_length) > _MAX_RESPONSE_BYTES:
                            raise _OidcFailure("OIDC response is too large")
                    except ValueError as exc:
                        raise _OidcFailure("OIDC response length is invalid") from exc
                body = bytearray()
                for chunk in response.iter_bytes():
                    body.extend(chunk)
                    if len(body) > _MAX_RESPONSE_BYTES:
                        raise _OidcFailure("OIDC response is too large")
                    budget.remaining()
            budget.remaining()
        except _OidcFailure:
            raise
        except Exception as exc:
            raise _OidcFailure("OIDC endpoint request failed") from exc
        try:
            document = json.loads(body)
        except (UnicodeError, json.JSONDecodeError) as exc:
            raise _OidcFailure("OIDC endpoint returned invalid JSON") from exc
        if not isinstance(document, dict):
            raise _OidcFailure("OIDC endpoint returned invalid JSON")
        budget.remaining()
        return document

    @staticmethod
    def _unverified_header(id_token: str) -> dict[str, Any]:
        parts = id_token.split(".")
        if len(parts) != 3 or not parts[0]:
            raise _OidcFailure("ID token format is invalid")
        encoded = parts[0]
        try:
            raw = base64.b64decode(
                encoded + "=" * (-len(encoded) % 4),
                altchars=b"-_",
                validate=True,
            )
            header = json.loads(raw)
        except (ValueError, UnicodeError, json.JSONDecodeError) as exc:
            raise _OidcFailure("ID token header is invalid") from exc
        if not isinstance(header, dict):
            raise _OidcFailure("ID token header is invalid")
        return header

    @staticmethod
    def _contains_kid(jwks: dict[str, Any], kid: str) -> bool:
        keys = jwks.get("keys", [])
        return any(
            isinstance(key, dict) and key.get("kid") == kid for key in keys
        )

    def _identity(
        self,
        provider: OidcProvider,
        claims: dict[str, Any],
        expected_nonce: str,
    ) -> VerifiedIdentity:
        if claims.get("iss") != provider.issuer:
            raise _OidcFailure("ID token issuer does not match")

        audience = claims.get("aud")
        audience_matches = audience == provider.client_id or (
            isinstance(audience, list)
            and all(isinstance(value, str) for value in audience)
            and provider.client_id in audience
        )
        if not audience_matches:
            raise _OidcFailure("ID token audience does not match")
        if "azp" in claims and claims["azp"] != provider.client_id:
            raise _OidcFailure("ID token authorized party does not match")

        now = self._clock.now().timestamp()
        expires = claims.get("exp")
        if (
            not self._number(expires)
            or float(expires) <= now - _CLOCK_SKEW_SECONDS
        ):
            raise _OidcFailure("ID token has expired")
        not_before = claims.get("nbf")
        if not_before is not None and (
            not self._number(not_before)
            or float(not_before) > now + _CLOCK_SKEW_SECONDS
        ):
            raise _OidcFailure("ID token is not active")

        nonce = claims.get("nonce")
        if not isinstance(nonce, str) or not hmac.compare_digest(
            nonce.encode(), expected_nonce.encode()
        ):
            raise _OidcFailure("ID token nonce does not match")
        subject = claims.get("sub")
        if not isinstance(subject, str) or not subject:
            raise _OidcFailure("ID token subject is invalid")

        raw_email = claims.get("email")
        email = normalize_email(raw_email) if isinstance(raw_email, str) else None
        raw_email_verified = claims.get("email_verified")
        email_verified = email is not None and (
            raw_email_verified is True or raw_email_verified == "true"
        )
        raw_name = claims.get("name")
        display_name = raw_name if isinstance(raw_name, str) else None
        identity_provider = (
            "google" if provider.name == "google" else f"oidc:{provider.name}"
        )
        return VerifiedIdentity(
            provider=identity_provider,
            subject=subject,
            email=email,
            email_verified=email_verified,
            display_name=display_name,
            trusted_for_linking=provider.trusted_for_linking,
        )

    @staticmethod
    def _number(value: object) -> bool:
        return (
            isinstance(value, (int, float))
            and not isinstance(value, bool)
            and math.isfinite(value)
        )
