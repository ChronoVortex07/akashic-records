"""Canonical email normalization for account matching and storage."""

from __future__ import annotations


_LOCAL_ATOM_CHARACTERS = frozenset(
    "abcdefghijklmnopqrstuvwxyz0123456789!#$%&'*+/=?^_`{|}~-"
)
_DOMAIN_LABEL_CHARACTERS = frozenset(
    "abcdefghijklmnopqrstuvwxyz0123456789-"
)


def normalize_email(raw: str) -> str | None:
    """Return the project's conservative email canonical form, or ``None``."""

    if not raw.isascii():
        return None
    normalized = raw.strip().lower()
    if (
        len(normalized) > 254
        or normalized.count("@") != 1
    ):
        return None
    local, domain = normalized.split("@", 1)
    if not 1 <= len(local) <= 64:
        return None
    local_atoms = local.split(".")
    if any(
        not atom or any(character not in _LOCAL_ATOM_CHARACTERS for character in atom)
        for atom in local_atoms
    ):
        return None
    domain_labels = domain.split(".")
    if len(domain_labels) < 2 or any(
        not 1 <= len(label) <= 63
        or label[0] == "-"
        or label[-1] == "-"
        or any(character not in _DOMAIN_LABEL_CHARACTERS for character in label)
        for label in domain_labels
    ):
        return None
    return normalized
