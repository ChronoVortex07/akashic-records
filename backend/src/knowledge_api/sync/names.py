from __future__ import annotations

import unicodedata

_FORBIDDEN_CHARACTERS = frozenset('/\\:*?"<>|')
_RESERVED_NAMES = frozenset(
    {"con", "prn", "aux", "nul"}
    | {f"com{number}" for number in range(1, 10)}
    | {f"lpt{number}" for number in range(1, 10)}
)


def validate_name(name: str) -> str | None:
    if not name:
        return "empty"
    if len(name.encode("utf-8")) > 255:
        return "too_long"
    if any(
        ord(character) < 0x20
        or ord(character) == 0x7F
        or character in _FORBIDDEN_CHARACTERS
        for character in name
    ):
        return "forbidden_character"
    if name in {".", ".."}:
        return "dot_name"
    if name.endswith((".", " ")):
        return "trailing_dot_or_space"
    if name.split(".", 1)[0].casefold() in _RESERVED_NAMES:
        return "reserved"
    return None


def name_key(name: str) -> str:
    return unicodedata.normalize("NFC", name).casefold()
