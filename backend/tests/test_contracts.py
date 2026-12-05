"""Shared-fixture and OpenAPI drift checks. The plugin's tests load the same fixture files."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest
from pydantic import BaseModel, ValidationError

from knowledge_api import schemas
from knowledge_api.app import build_fastapi
from knowledge_api.config import Settings
from knowledge_api.errors import ErrorCode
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

SYNC_MODELS: dict[str, type[BaseModel]] = {
    name: getattr(schemas, name)
    for name in (
        "AcceptInvitationResponse",
        "Invitation",
        "InvitationsResponse",
        "InviteRequest",
        "InviteResponse",
        "PendingInvitation",
        "PeopleView",
        "Person",
        "SetRoleRequest",
        "ApplyOpsRequest",
        "ApplyOpsResponse",
        "CreateVaultRequest",
        "CreateVaultResponse",
        "EmptyTrashRequest",
        "EmptyTrashResponse",
        "FeedEvent",
        "FeedPage",
        "NodeView",
        "OpResult",
        "PassGrant",
        "PassesRequest",
        "PassesResponse",
        "RestoreVersionRequest",
        "RestoreVersionResponse",
        "SyncInfo",
        "TrashEntry",
        "TrashResponse",
        "TreeOp",
        "TreeSnapshot",
        "VaultInfo",
        "VaultsResponse",
        "VersionInfo",
        "VersionsResponse",
        "VersionTextResponse",
    )
}
SYNC_VALID = sorted((CONTRACTS / "examples" / "sync").glob("*.json"))
SYNC_INVALID = sorted((CONTRACTS / "examples" / "sync" / "invalid").glob("*.json"))
ATTACHMENT_MODELS = (
    "CommitResponse",
    "FileVersionsResponse",
    "NodeView",
    "PieceResponse",
    "RestoreFileResponse",
    "StartUploadRequest",
    "StartUploadResponse",
    "StorageInfo",
)
ALL_SYNC_MODELS = {
    **SYNC_MODELS,
    **{name: getattr(schemas, name) for name in ATTACHMENT_MODELS},
}
OP_SPECIFIC_INVALID = {
    "TreeOp--create-null-required-fields.json",
    "TreeOp--rename-null-expected-revision.json",
    "TreeOp--move-null-expected-revision.json",
    "TreeOp--delete-null-expected-revision.json",
}


def _model_for(path: Path) -> type[BaseModel]:
    return MODELS[path.name.split("--", 1)[0]]


def test_fixture_sets_cover_every_schema() -> None:
    assert {p.name.split("--")[0] for p in VALID} == set(MODELS)
    assert {p.name.split("--")[0] for p in INVALID} == set(MODELS)


def test_sync_fixture_sets_cover_every_sync_schema() -> None:
    assert {p.name.split("--")[0] for p in SYNC_VALID} == set(ALL_SYNC_MODELS)
    assert {p.name.split("--")[0] for p in SYNC_INVALID} == set(SYNC_MODELS) | {"StartUploadRequest"}
    assert OP_SPECIFIC_INVALID <= {path.name for path in SYNC_INVALID}


@pytest.mark.parametrize("path", VALID, ids=lambda p: p.name)
def test_valid_fixture_matches_server_model(path: Path) -> None:
    # strict=True: no lax coercion ("1" -> 1), matching the plugin's validators.
    _model_for(path).model_validate(json.loads(path.read_text()), strict=True)


@pytest.mark.parametrize("path", INVALID, ids=lambda p: p.name)
def test_invalid_fixture_is_rejected_by_server_model(path: Path) -> None:
    with pytest.raises(ValidationError):
        _model_for(path).model_validate(json.loads(path.read_text()), strict=True)


@pytest.mark.parametrize("path", SYNC_VALID, ids=lambda p: p.name)
def test_valid_sync_fixture_matches_server_model(path: Path) -> None:
    ALL_SYNC_MODELS[path.name.split("--", 1)[0]].model_validate(
        json.loads(path.read_text()), strict=True
    )


@pytest.mark.parametrize("name", ATTACHMENT_MODELS)
def test_attachment_contract_examples_match_server_models(name: str) -> None:
    paths = sorted((CONTRACTS / "examples" / "sync").glob(f"{name}--*.json"))
    assert paths
    model = getattr(schemas, name)
    for path in paths:
        model.model_validate(json.loads(path.read_text()), strict=True)


def test_empty_attachment_requests_forbid_fields() -> None:
    for model in (schemas.CommitUploadRequest, schemas.RestoreFileRequest):
        assert model.model_validate({}, strict=True).model_dump() == {}
        with pytest.raises(ValidationError):
            model.model_validate({"unexpected": True}, strict=True)


def test_attachment_error_codes_are_pinned() -> None:
    assert {
        ErrorCode.QUOTA_EXCEEDED: "quota_exceeded",
        ErrorCode.FILE_TOO_LARGE: "file_too_large",
        ErrorCode.PIECE_MISMATCH: "piece_mismatch",
        ErrorCode.UPLOAD_MISMATCH: "upload_mismatch",
        ErrorCode.TOO_MANY_UPLOADS: "too_many_uploads",
        ErrorCode.RANGE_NOT_SATISFIABLE: "range_not_satisfiable",
    } == {code: str(code) for code in (
        ErrorCode.QUOTA_EXCEEDED,
        ErrorCode.FILE_TOO_LARGE,
        ErrorCode.PIECE_MISMATCH,
        ErrorCode.UPLOAD_MISMATCH,
        ErrorCode.TOO_MANY_UPLOADS,
        ErrorCode.RANGE_NOT_SATISFIABLE,
    )}


@pytest.mark.parametrize("path", SYNC_INVALID, ids=lambda p: p.name)
def test_invalid_sync_fixture_is_rejected_by_server_model(path: Path) -> None:
    with pytest.raises(ValidationError):
        ALL_SYNC_MODELS[path.name.split("--", 1)[0]].model_validate(
            json.loads(path.read_text()), strict=True
        )


def test_committed_openapi_matches_code() -> None:
    settings = Settings(tokens_file=Path("/nonexistent/tokens.json"))
    generated = build_fastapi(settings, TokenStore(settings.tokens_file)).openapi()
    committed = json.loads((CONTRACTS / "openapi.json").read_text())
    assert generated == committed, (
        "contracts/openapi.json is stale: regenerate with "
        "`python -m knowledge_api.cli openapi > contracts/openapi.json` and review the API diff"
    )


def test_server_vault_responses_always_include_owner_name() -> None:
    with pytest.raises(ValidationError):
        schemas.VaultInfo.model_validate({"id": "10" * 16, "name": "Personal", "role": "owner"})


def test_sharing_openapi_routes_and_empty_responses() -> None:
    from tests.test_route_inventory import SHARING_ROUTES

    settings = Settings(tokens_file=Path("/nonexistent/tokens.json"))
    document = build_fastapi(settings, TokenStore(settings.tokens_file)).openapi()
    for method, path in SHARING_ROUTES:
        assert method.lower() in document["paths"][path]
    invite = document["paths"]["/v2/vaults/{vault_id}/invitations"]["post"]
    assert invite["responses"]["202"]["content"]["application/json"]["schema"] == {"$ref": "#/components/schemas/InviteResponse"}
    for path, method in [
        ("/v2/vaults/{vault_id}/invitations/{invitation_id}", "delete"),
        ("/v2/vaults/{vault_id}/people/{user_id}", "delete"),
        ("/v2/vaults/{vault_id}/leave", "post"),
        ("/v2/invitations/{id}/decline", "post"),
    ]:
        assert "content" not in document["paths"][path][method]["responses"]["204"]


def test_attachment_openapi_exposes_all_public_routes_and_raw_binary_bodies() -> None:
    settings = Settings(tokens_file=Path("/nonexistent/tokens.json"))
    document = build_fastapi(settings, TokenStore(settings.tokens_file)).openapi()
    expected = {
        ("get", "/v2/storage"),
        ("post", "/v2/vaults/{vault_id}/uploads"),
        ("put", "/v2/uploads/{upload_id}/pieces/{index}"),
        ("post", "/v2/uploads/{upload_id}/commit"),
        ("delete", "/v2/uploads/{upload_id}"),
        ("get", "/v2/files/{node_id}/content"),
        ("get", "/v2/files/{node_id}/versions"),
        ("post", "/v2/files/{node_id}/versions/{version_id}/restore"),
        ("put", "/v2/files/{node_id}/versions/{version_id}/thumbnail"),
        ("get", "/v2/files/{node_id}/versions/{version_id}/thumbnail"),
        ("put", "/v2/files/{node_id}/thumbnails/{sha256}"),
        ("get", "/v2/files/{node_id}/thumbnails/{sha256}"),
    }
    assert {
        (method, path)
        for path, path_item in document["paths"].items()
        for method in path_item
        if (method, path) in expected
    } == expected

    piece = document["paths"]["/v2/uploads/{upload_id}/pieces/{index}"]["put"]
    assert piece["requestBody"] == {
        "required": True,
        "content": {
            "application/octet-stream": {
                "schema": {"type": "string", "format": "binary"}
            }
        },
    }
    piece_hash = next(
        parameter
        for parameter in piece["parameters"]
        if parameter["in"] == "header" and parameter["name"] == "X-Piece-Sha256"
    )
    assert piece_hash["required"] is True

    thumbnail = document["paths"][
        "/v2/files/{node_id}/versions/{version_id}/thumbnail"
    ]["put"]
    assert thumbnail["requestBody"] == {
        "required": True,
        "content": {
            "image/jpeg": {"schema": {"type": "string", "format": "binary"}},
            "image/webp": {"schema": {"type": "string", "format": "binary"}},
        },
    }
    assert document["paths"][
        "/v2/files/{node_id}/thumbnails/{sha256}"
    ]["put"]["requestBody"] == thumbnail["requestBody"]


def test_tree_op_conditionals_make_operation_fields_non_null() -> None:
    settings = Settings(tokens_file=Path("/nonexistent/tokens.json"))
    tree_op = build_fastapi(
        settings, TokenStore(settings.tokens_file)
    ).openapi()["components"]["schemas"]["TreeOp"]

    create_then, revision_then = [item["then"] for item in tree_op["allOf"]]
    assert create_then["properties"] == {
        "name": {"type": "string"},
        "kind": {
            "type": "string",
            "enum": ["folder", "note", "file"],
        },
    }
    assert revision_then["properties"] == {
        "expected_revision": {"type": "integer", "minimum": 1}
    }


def _walk_openapi(value: Any):
    if isinstance(value, dict):
        yield value
        for child in value.values():
            yield from _walk_openapi(child)
    elif isinstance(value, list):
        for child in value:
            yield from _walk_openapi(child)


def _resolve_json_pointer(document: dict[str, Any], reference: str) -> Any:
    assert reference.startswith("#/"), f"external OpenAPI reference is not supported: {reference}"
    target: Any = document
    for raw_part in reference[2:].split("/"):
        part = raw_part.replace("~1", "/").replace("~0", "~")
        target = target[part]
    return target


def test_every_openapi_reference_resolves() -> None:
    settings = Settings(tokens_file=Path("/nonexistent/tokens.json"))
    document = build_fastapi(settings, TokenStore(settings.tokens_file)).openapi()
    objects = list(_walk_openapi(document))
    assert all("$defs" not in item for item in objects)

    references = [item["$ref"] for item in objects if "$ref" in item]
    assert references
    for reference in references:
        _resolve_json_pointer(document, reference)
