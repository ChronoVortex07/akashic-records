"""Service configuration, read once from the environment (KAPI_* variables)."""

from __future__ import annotations

import os
import re
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path

_INSTANCE_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._ -]{0,63}$")
_LOG_LEVELS = {"DEBUG", "INFO", "WARNING", "ERROR"}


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


@dataclass(frozen=True)
class Settings:
    tokens_file: Path
    releases_dir: Path = Path("/data/releases")
    instance_name: str = "knowledge-api"
    max_body_bytes: int = 16 * 1024
    request_timeout_s: float = 10.0
    expose_docs: bool = False
    log_level: str = "INFO"

    @classmethod
    def from_env(cls, env: Mapping[str, str] | None = None) -> Settings:
        env = os.environ if env is None else env
        instance = env.get("KAPI_INSTANCE_NAME", "") or "knowledge-api"
        if not _INSTANCE_RE.match(instance):
            raise ConfigError("KAPI_INSTANCE_NAME must be 1-64 chars of [A-Za-z0-9._ -]")
        level = (env.get("KAPI_LOG_LEVEL", "") or "INFO").upper()
        if level not in _LOG_LEVELS:
            raise ConfigError(f"KAPI_LOG_LEVEL must be one of {sorted(_LOG_LEVELS)}")
        return cls(
            tokens_file=Path(env.get("KAPI_TOKENS_FILE", "") or "/data/tokens.json"),
            releases_dir=Path(env.get("KAPI_RELEASES_DIR", "") or "/data/releases"),
            instance_name=instance,
            max_body_bytes=_int(env, "KAPI_MAX_BODY_BYTES", 16 * 1024, 256, 1024 * 1024),
            request_timeout_s=_float(env, "KAPI_REQUEST_TIMEOUT_S", 10.0, 0.1, 120.0),
            expose_docs=_bool(env, "KAPI_EXPOSE_DOCS", False),
            log_level=level,
        )
