from __future__ import annotations

import json
from typing import TypedDict, cast

from knowledge_api.sync.names import name_key, validate_name

from .conftest import CONTRACTS


class ValidName(TypedDict):
    name: str
    key: str


class InvalidName(TypedDict):
    name: str
    error: str


class NameFixture(TypedDict):
    valid: list[ValidName]
    invalid: list[InvalidName]


def test_valid_names_match_shared_contract() -> None:
    fixture = _fixture()
    for case in fixture["valid"]:
        assert validate_name(case["name"]) is None
        assert name_key(case["name"]) == case["key"]


def test_invalid_names_match_shared_contract() -> None:
    fixture = _fixture()
    for case in fixture["invalid"]:
        assert validate_name(case["name"]) == case["error"]


def _fixture() -> NameFixture:
    path = CONTRACTS / "sync" / "names.json"
    return cast(NameFixture, json.loads(path.read_text()))
