"""Generation, hashing, and parsing helpers for account credentials."""

from __future__ import annotations

import hashlib
import hmac
import re
import secrets
from dataclasses import dataclass
from pathlib import Path
from typing import Literal

from knowledge_api.config import ConfigError

CredentialPrefix = Literal["kat", "krt", "kws", "kfl", "kin"]

_CREDENTIAL_PREFIXES = frozenset({"kat", "krt", "kws", "kfl", "kin"})
_CROCKFORD_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
_USER_CODE_RE = re.compile(r"[0123456789ABCDEFGHJKMNPQRSTVWXYZ]{10}")
_AMBIGUOUS_USER_CODE_CHARS = str.maketrans({"O": "0", "I": "1", "L": "1"})


@dataclass(frozen=True)
class Credential:
    id: str
    plaintext: str
    hash: str


def hash_credential(plaintext: str) -> str:
    """Return the SHA-256 hex digest of a complete credential string."""

    return hashlib.sha256(plaintext.encode("utf-8")).hexdigest()


def new_credential(prefix: CredentialPrefix) -> Credential:
    """Generate a high-entropy credential whose plaintext is returned only once."""

    if prefix not in _CREDENTIAL_PREFIXES:
        raise ValueError("unsupported credential prefix")
    credential_id = secrets.token_hex(8)
    plaintext = f"{prefix}_{credential_id}_{secrets.token_urlsafe(32)}"
    return Credential(
        id=credential_id,
        plaintext=plaintext,
        hash=hash_credential(plaintext),
    )


def looks_like(prefix: str, text: str) -> bool:
    """Check a credential's complete shape without authenticating it."""

    pattern = rf"{re.escape(prefix)}_[0-9a-f]{{16}}_[A-Za-z0-9_-]{{43}}"
    return re.fullmatch(pattern, text) is not None


def new_user_code() -> str:
    """Return ten raw Crockford base32 characters, without display punctuation."""

    return "".join(secrets.choice(_CROCKFORD_ALPHABET) for _ in range(10))


def format_user_code(code: str) -> str:
    """Render a raw user code in its human-friendly ``XXXXX-XXXXX`` form."""

    if _USER_CODE_RE.fullmatch(code) is None:
        raise ValueError("user code must be ten Crockford base32 characters")
    return f"{code[:5]}-{code[5:]}"


def normalize_user_code(text: str) -> str | None:
    """Normalize forgiving human input to a raw ten-character user code."""

    normalized = (
        text.strip()
        .replace("-", "")
        .replace(" ", "")
        .upper()
        .translate(_AMBIGUOUS_USER_CODE_CHARS)
    )
    if _USER_CODE_RE.fullmatch(normalized) is None:
        return None
    return normalized


def new_email_code() -> str:
    """Return a zero-padded, six-digit email verification code."""

    return f"{secrets.randbelow(10**6):06d}"


def keyed_hash(key: bytes, value: str) -> str:
    """Return an HMAC-SHA256 hex digest of a UTF-8 string."""

    return hmac.new(key, value.encode("utf-8"), hashlib.sha256).hexdigest()


def load_secret_key(path: Path) -> bytes:
    """Read a secret key as raw bytes, requiring at least 256 bits of material."""

    try:
        key = path.read_bytes()
    except OSError as exc:
        raise ConfigError(f"secret key file {path} could not be read") from exc
    if len(key) < 32:
        raise ConfigError(f"secret key file {path} must contain at least 32 bytes")
    return key
