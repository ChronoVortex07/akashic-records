"""Canonical email normalization for account matching and storage."""

from __future__ import annotations

import unicodedata


def normalize_email(raw: str) -> str | None:
    """Return the project's conservative email canonical form, or ``None``."""

    normalized = raw.strip().lower()
    if len(normalized) > 254 or normalized.count("@") != 1:
        return None
    local, domain = normalized.split("@")
    if not local or not domain:
        return None
    if any(
        character.isspace() or unicodedata.category(character) == "Cc"
        for character in normalized
    ):
        return None
    return normalized
