"""Service configuration, read once from the environment (KAPI_* variables)."""

from __future__ import annotations

import os
import re
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import urlsplit

_INSTANCE_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._ -]{0,63}$")
_LOG_LEVELS = {"DEBUG", "INFO", "WARNING", "ERROR"}
_JOIN_MODES = {"open", "approval", "invite"}
_EMAIL_BACKENDS = {"smtp", "file", "disabled"}
_LOOPBACK_HOSTS = {"127.0.0.1", "::1", "localhost"}
PIECE_BYTES = 4 * 1024 * 1024


class ConfigError(ValueError):
    """Raised for invalid configuration. Messages never include secret values."""


def _int(env: Mapping[str, str], name: str, default: int, lo: int, hi: int) -> int:
    raw = env.get(name)
    if raw is None or raw == "":
        return default
    try:
        value = int(raw)
    except ValueError as exc:
        raise ConfigError(f"{name} must be an integer") from exc
    if not lo <= value <= hi:
        raise ConfigError(f"{name} must be between {lo} and {hi}")
    return value


def _float(env: Mapping[str, str], name: str, default: float, lo: float, hi: float) -> float:
    raw = env.get(name)
    if raw is None or raw == "":
        return default
    try:
        value = float(raw)
    except ValueError as exc:
        raise ConfigError(f"{name} must be a number") from exc
    if not lo <= value <= hi:
        raise ConfigError(f"{name} must be between {lo} and {hi}")
    return value


def _bool(env: Mapping[str, str], name: str, default: bool) -> bool:
    raw = env.get(name)
    if raw is None or raw == "":
        return default
    lowered = raw.strip().lower()
    if lowered in {"1", "true", "yes", "on"}:
        return True
    if lowered in {"0", "false", "no", "off"}:
        return False
    raise ConfigError(f"{name} must be a boolean (true/false)")


def _optional_path(env: Mapping[str, str], name: str) -> Path | None:
    raw = env.get(name)
    return Path(raw) if raw else None


def _public_url(env: Mapping[str, str]) -> str:
    raw = env.get("KAPI_PUBLIC_URL", "")
    if not raw:
        return ""
    try:
        parsed = urlsplit(raw)
        # Reading port also validates it, including non-numeric and out-of-range values.
        parsed.port
    except ValueError as exc:
        raise ConfigError("KAPI_PUBLIC_URL must be a valid URL") from exc
    if not parsed.hostname or parsed.username is not None or parsed.password is not None:
        raise ConfigError("KAPI_PUBLIC_URL must be a valid URL without credentials")
    if parsed.scheme == "http" and parsed.hostname in _LOOPBACK_HOSTS:
        return raw.rstrip("/")
    if parsed.scheme != "https":
        raise ConfigError("KAPI_PUBLIC_URL must use https (http is allowed only for loopback hosts)")
    return raw.rstrip("/")


def _sync_url(env: Mapping[str, str]) -> str:
    raw = env.get("KAPI_SYNC_URL", "")
    if not raw:
        return ""
    try:
        parsed = urlsplit(raw)
        parsed.port
    except ValueError as exc:
        raise ConfigError("KAPI_SYNC_URL must be a valid WebSocket URL") from exc
    if (
        not parsed.hostname
        or parsed.username is not None
        or parsed.password is not None
    ):
        raise ConfigError("KAPI_SYNC_URL must be a valid WebSocket URL without credentials")
    if parsed.scheme == "ws" and parsed.hostname in _LOOPBACK_HOSTS:
        return raw
    if parsed.scheme != "wss":
        raise ConfigError("KAPI_SYNC_URL must use wss (ws is allowed only for loopback hosts)")
    return raw


@dataclass(frozen=True)
class Settings:
    tokens_file: Path = Path("/data/tokens.json")
    instance_name: str = "knowledge-api"
    max_body_bytes: int = 16 * 1024
    request_timeout_s: float = 10.0
    expose_docs: bool = False
    log_level: str = "INFO"
    data_dir: Path = Path("/data")
    public_url: str = ""
    join_mode: str = "approval"
    secret_key_file: Path = Path("/run/secrets/kapi_secret_key")
    email_backend: str = "disabled"
    smtp_host: str = ""
    smtp_port: int = 587
    smtp_username: str = ""
    smtp_password_file: Path | None = None
    smtp_from: str = ""
    smtp_starttls: bool = True
    email_file_dir: Path | None = None
    allow_insecure_test_features: bool = False
    oidc_providers_file: Path | None = None
    default_quota_bytes: int = 10 * 1024**3
    client_ip_header: str = ""
    terms_file: Path | None = None
    privacy_file: Path | None = None
    internal_socket: Path | None = None
    sync_socket: Path | None = None
    internal_secret_file: Path | None = None
    pass_signing_key_file: Path | None = None
    pass_previous_key_file: Path | None = None
    sync_url: str = ""
    max_connections: int = 256
    max_file_bytes: int = 268_435_456
    mobile_download_bytes: int = 20_971_520
    file_request_timeout_s: float = 60.0

    @property
    def staging_dir(self) -> Path:
        return self.data_dir / "staging"

    @property
    def sync_enabled(self) -> bool:
        return all(
            (
                self.internal_socket is not None,
                self.sync_socket is not None,
                self.internal_secret_file is not None,
                self.pass_signing_key_file is not None,
                bool(self.sync_url),
            )
        )

    @classmethod
    def from_env(cls, env: Mapping[str, str] | None = None) -> Settings:
        env = os.environ if env is None else env
        instance = env.get("KAPI_INSTANCE_NAME", "") or "knowledge-api"
        if not _INSTANCE_RE.match(instance):
            raise ConfigError("KAPI_INSTANCE_NAME must be 1-64 chars of [A-Za-z0-9._ -]")
        level = (env.get("KAPI_LOG_LEVEL", "") or "INFO").upper()
        if level not in _LOG_LEVELS:
            raise ConfigError(f"KAPI_LOG_LEVEL must be one of {sorted(_LOG_LEVELS)}")
        join_mode = env.get("KAPI_JOIN_MODE", "") or "approval"
        if join_mode not in _JOIN_MODES:
            raise ConfigError(f"KAPI_JOIN_MODE must be one of {sorted(_JOIN_MODES)}")
        email_backend = env.get("KAPI_EMAIL_BACKEND", "") or "disabled"
        if email_backend not in _EMAIL_BACKENDS:
            raise ConfigError(f"KAPI_EMAIL_BACKEND must be one of {sorted(_EMAIL_BACKENDS)}")
        allow_insecure = _bool(env, "KAPI_ALLOW_INSECURE_TEST_FEATURES", False)
        if email_backend == "file" and not allow_insecure:
            raise ConfigError(
                "KAPI_EMAIL_BACKEND=file requires KAPI_ALLOW_INSECURE_TEST_FEATURES=true"
            )
        internal_socket = _optional_path(env, "KAPI_INTERNAL_SOCKET")
        sync_socket = _optional_path(env, "KAPI_SYNC_SOCKET")
        internal_secret_file = _optional_path(env, "KAPI_INTERNAL_SECRET_FILE")
        pass_signing_key_file = _optional_path(env, "KAPI_PASS_SIGNING_KEY_FILE")
        sync_url = _sync_url(env)
        sync_required = (
            internal_socket,
            sync_socket,
            internal_secret_file,
            pass_signing_key_file,
            sync_url,
        )
        if any(sync_required) and not all(sync_required):
            raise ConfigError(
                "sync configuration requires KAPI_INTERNAL_SOCKET, KAPI_SYNC_SOCKET, "
                "KAPI_INTERNAL_SECRET_FILE, KAPI_PASS_SIGNING_KEY_FILE, and KAPI_SYNC_URL"
            )
        max_file_bytes = _int(
            env,
            "KAPI_MAX_FILE_BYTES",
            268_435_456,
            1_048_576,
            2_147_483_648,
        )
        mobile_download_bytes = _int(
            env,
            "KAPI_MOBILE_DOWNLOAD_BYTES",
            20_971_520,
            0,
            max_file_bytes,
        )
        if mobile_download_bytes > max_file_bytes:
            raise ConfigError(
                "KAPI_MOBILE_DOWNLOAD_BYTES must be between 0 and "
                f"{max_file_bytes}"
            )
        return cls(
            tokens_file=Path(env.get("KAPI_TOKENS_FILE", "") or "/data/tokens.json"),
            instance_name=instance,
            max_body_bytes=_int(env, "KAPI_MAX_BODY_BYTES", 16 * 1024, 256, 1024 * 1024),
            request_timeout_s=_float(env, "KAPI_REQUEST_TIMEOUT_S", 10.0, 0.1, 120.0),
            expose_docs=_bool(env, "KAPI_EXPOSE_DOCS", False),
            log_level=level,
            data_dir=Path(env.get("KAPI_DATA_DIR", "") or "/data"),
            public_url=_public_url(env),
            join_mode=join_mode,
            secret_key_file=Path(
                env.get("KAPI_SECRET_KEY_FILE", "") or "/run/secrets/kapi_secret_key"
            ),
            email_backend=email_backend,
            smtp_host=env.get("KAPI_SMTP_HOST", ""),
            smtp_port=_int(env, "KAPI_SMTP_PORT", 587, 1, 65535),
            smtp_username=env.get("KAPI_SMTP_USERNAME", ""),
            smtp_password_file=_optional_path(env, "KAPI_SMTP_PASSWORD_FILE"),
            smtp_from=env.get("KAPI_SMTP_FROM", ""),
            smtp_starttls=_bool(env, "KAPI_SMTP_STARTTLS", True),
            email_file_dir=_optional_path(env, "KAPI_EMAIL_FILE_DIR"),
            allow_insecure_test_features=allow_insecure,
            oidc_providers_file=_optional_path(env, "KAPI_OIDC_PROVIDERS_FILE"),
            default_quota_bytes=_int(
                env, "KAPI_DEFAULT_QUOTA_BYTES", 10 * 1024**3, 1, 2**63 - 1
            ),
            client_ip_header=env.get("KAPI_CLIENT_IP_HEADER", ""),
            terms_file=_optional_path(env, "KAPI_TERMS_FILE"),
            privacy_file=_optional_path(env, "KAPI_PRIVACY_FILE"),
            internal_socket=internal_socket,
            sync_socket=sync_socket,
            internal_secret_file=internal_secret_file,
            pass_signing_key_file=pass_signing_key_file,
            pass_previous_key_file=_optional_path(
                env,
                "KAPI_PASS_PREVIOUS_KEY_FILE",
            ),
            sync_url=sync_url,
            max_connections=_int(
                env,
                "KAPI_MAX_CONNECTIONS",
                256,
                64,
                4096,
            ),
            max_file_bytes=max_file_bytes,
            mobile_download_bytes=mobile_download_bytes,
            file_request_timeout_s=_float(
                env,
                "KAPI_FILE_REQUEST_TIMEOUT_S",
                60.0,
                0.1,
                120.0,
            ),
        )
