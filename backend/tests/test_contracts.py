"""Shared-fixture and OpenAPI drift checks. The plugin's tests load the same fixture files."""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from pydantic import BaseModel, ValidationError

from knowledge_api import schemas
from knowledge_api.app import build_fastapi
from knowledge_api.config import Settings
from knowledge_api.tokens import TokenStore

from .conftest import CONTRACTS

MODELS: dict[str, type[BaseModel]] = {
    name: getattr(schemas, name)
    for name in (
        "HealthResponse",
        "CapabilitiesResponse",
        "CapabilitiesV2",
        "ConnectionTestRequest",
        "ConnectionTestResponse",
        "DevicesResponse",
        "ErrorEnvelope",
        "MeResponse",
        "TokenResponse",
    )
}
VALID = sorted((CONTRACTS / "examples").glob("*.json"))
INVALID = sorted((CONTRACTS / "examples" / "invalid").glob("*.json"))


def _model_for(path: Path) -> type[BaseModel]:
    return MODELS[path.name.split("--", 1)[0]]


def test_fixture_sets_cover_every_schema() -> None:
    assert {p.name.split("--")[0] for p in VALID} == set(MODELS)
    assert {p.name.split("--")[0] for p in INVALID} == set(MODELS)


@pytest.mark.parametrize("path", VALID, ids=lambda p: p.name)
def test_valid_fixture_matches_server_model(path: Path) -> None:
    # strict=True: no lax coercion ("1" -> 1), matching the plugin's validators.
    _model_for(path).model_validate(json.loads(path.read_text()), strict=True)


@pytest.mark.parametrize("path", INVALID, ids=lambda p: p.name)
def test_invalid_fixture_is_rejected_by_server_model(path: Path) -> None:
    with pytest.raises(ValidationError):
        _model_for(path).model_validate(json.loads(path.read_text()), strict=True)


def test_committed_openapi_matches_code() -> None:
    settings = Settings(tokens_file=Path("/nonexistent/tokens.json"))
    generated = build_fastapi(settings, TokenStore(settings.tokens_file)).openapi()
    committed = json.loads((CONTRACTS / "openapi.json").read_text())
    assert generated == committed, (
        "contracts/openapi.json is stale: regenerate with "
        "`python -m knowledge_api.cli openapi > contracts/openapi.json` and review the API diff"
    )
