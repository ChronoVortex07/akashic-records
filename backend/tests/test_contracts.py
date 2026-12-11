"""Shared-fixture and OpenAPI drift checks. The plugin's tests load the same fixture files."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Annotated, Any, Literal

import pytest
from pydantic import BaseModel, ConfigDict, Field, TypeAdapter, ValidationError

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
CLIENT_SEMANTIC_INVALID = {
    "FeedEvent--root-mounted-without-mount.json",
    "OpResult--moved-without-root-id.json",
}

ROOT_MODELS: dict[str, type[BaseModel]] = {
    name: getattr(schemas, name)
    for name in (
        "CreateRootRequest",
        "GrantCompanionsRequest",
        "Placement",
        "PlacementsResponse",
        "RenameRootRequest",
        "RootInfo",
        "RootsResponse",
        "SplitRootRequest",
    )
}
ROOT_VALID = sorted((CONTRACTS / "examples" / "sync" / "roots").glob("*.json"))
ROOT_INVALID = sorted(
    (CONTRACTS / "examples" / "sync" / "roots" / "invalid").glob("*.json")
)


class _MuxSeq(BaseModel):
    model_config = ConfigDict(extra="forbid")
    type: Literal["seq"]
    root_id: str = Field(pattern=r"^[0-9a-f]{32}$")
    seq: int = Field(ge=0)


class _MuxAccount(BaseModel):
    model_config = ConfigDict(extra="forbid")
    type: Literal["account"]
    seq: int = Field(ge=0)


class _MuxDenied(BaseModel):
    model_config = ConfigDict(extra="forbid")
    type: Literal["denied"]
    root_id: str = Field(pattern=r"^[0-9a-f]{32}$")


class _MuxRevoked(BaseModel):
    model_config = ConfigDict(extra="forbid")
    type: Literal["revoked"]
    root_id: str = Field(pattern=r"^[0-9a-f]{32}$")


class _MuxPing(BaseModel):
    model_config = ConfigDict(extra="forbid")
    type: Literal["ping"]


_MUX_SERVER_FRAME = TypeAdapter(
    Annotated[
        _MuxSeq | _MuxAccount | _MuxDenied | _MuxRevoked | _MuxPing,
        Field(discriminator="type"),
    ]
)
FEED_V2_MODELS: dict[str, type[BaseModel] | TypeAdapter[Any]] = {
    "AccountFeedEvent": schemas.AccountFeedEvent,
    "AccountFeedPage": schemas.AccountFeedPage,
    "MuxServerFrame": _MUX_SERVER_FRAME,
}
FEED_V2_VALID = sorted(
    (CONTRACTS / "examples" / "sync" / "feed-v2").glob("*.json")
)
FEED_V2_INVALID = sorted(
    (CONTRACTS / "examples" / "sync" / "feed-v2" / "invalid").glob("*.json")
)


def _model_for(path: Path) -> type[BaseModel]:
    return MODELS[path.name.split("--", 1)[0]]


def test_fixture_sets_cover_every_schema() -> None:
    assert {p.name.split("--")[0] for p in VALID} == set(MODELS)
    assert {p.name.split("--")[0] for p in INVALID} == set(MODELS)


def test_sync_fixture_sets_cover_every_sync_schema() -> None:
    assert {p.name.split("--")[0] for p in SYNC_VALID} == set(ALL_SYNC_MODELS)
    assert {p.name.split("--")[0] for p in SYNC_INVALID} == set(SYNC_MODELS) | {"StartUploadRequest"}
    assert OP_SPECIFIC_INVALID <= {path.name for path in SYNC_INVALID}


def _validate_contract_fixture(
    models: dict[str, type[BaseModel] | TypeAdapter[Any]],
    path: Path,
) -> None:
    model = models[path.name.split("--", 1)[0]]
    value = json.loads(path.read_text())
    if isinstance(model, TypeAdapter):
        model.validate_python(value, strict=True)
    else:
        model.model_validate(value, strict=True)


def test_root_and_feed_v2_fixture_sets_cover_their_models() -> None:
    for paths, models in (
        (ROOT_VALID, ROOT_MODELS),
        (ROOT_INVALID, ROOT_MODELS),
        (FEED_V2_VALID, FEED_V2_MODELS),
        (FEED_V2_INVALID, FEED_V2_MODELS),
    ):
        assert paths
        assert {path.name.split("--", 1)[0] for path in paths} == set(models)


@pytest.mark.parametrize("path", ROOT_VALID + FEED_V2_VALID, ids=lambda p: p.name)
def test_valid_root_and_feed_v2_fixture_matches_server_contract(path: Path) -> None:
    models = ROOT_MODELS if path.parent.name == "roots" else FEED_V2_MODELS
    _validate_contract_fixture(models, path)


@pytest.mark.parametrize("path", ROOT_INVALID + FEED_V2_INVALID, ids=lambda p: p.name)
def test_invalid_root_and_feed_v2_fixture_is_rejected_by_server_contract(
    path: Path,
) -> None:
    models = ROOT_MODELS if path.parent.parent.name == "roots" else FEED_V2_MODELS
    with pytest.raises(ValidationError):
        _validate_contract_fixture(models, path)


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


@pytest.mark.parametrize(
    "path",
    [path for path in SYNC_INVALID if path.name not in CLIENT_SEMANTIC_INVALID],
    ids=lambda p: p.name,
)
def test_invalid_sync_fixture_is_rejected_by_server_model(path: Path) -> None:
    with pytest.raises(ValidationError):
        ALL_SYNC_MODELS[path.name.split("--", 1)[0]].model_validate(
            json.loads(path.read_text()), strict=True
        )


@pytest.mark.parametrize(
    "path",
    [path for path in SYNC_INVALID if path.name in CLIENT_SEMANTIC_INVALID],
    ids=lambda p: p.name,
)
def test_client_semantic_invalid_fixture_matches_server_openapi_shape(
    path: Path,
) -> None:
    # These response relationships are guaranteed by server behavior but are
    # not declared by the generated Pydantic/OpenAPI field schema. Confirm the
    # shared fixture still uses the authoritative wire fields; the plugin parser
    # separately rejects the impossible response.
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


def test_invitation_openapi_requires_companions() -> None:
    settings = Settings(tokens_file=Path("/nonexistent/tokens.json"))
    document = build_fastapi(settings, TokenStore(settings.tokens_file)).openapi()
    invitation = document["components"]["schemas"]["Invitation"]
    assert "companions" in invitation["required"]


@pytest.mark.parametrize("action", ["trash", "restore"])
def test_root_trash_and_restore_openapi_declare_the_nested_root_conflict(action: str) -> None:
    settings = Settings(tokens_file=Path("/nonexistent/tokens.json"))
    document = build_fastapi(settings, TokenStore(settings.tokens_file)).openapi()
    responses = document["paths"][f"/v2/roots/{{root_id}}/{action}"]["post"]["responses"]
    assert "409" in responses
    assert responses["409"]["content"]["application/json"]["schema"] == {
        "$ref": "#/components/schemas/ErrorEnvelope",
    }


def test_split_openapi_declares_conflict_error_envelope() -> None:
    settings = Settings(tokens_file=Path("/nonexistent/tokens.json"))
    document = build_fastapi(settings, TokenStore(settings.tokens_file)).openapi()
    responses = document["paths"]["/v2/roots/{root_id}/split"]["post"]["responses"]
    assert "409" in responses
    assert responses["409"]["content"]["application/json"]["schema"] == {
        "$ref": "#/components/schemas/ErrorEnvelope",
    }
    for code in ("split_busy", "too_deep", "conflict"):
        assert code in responses["409"]["description"]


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
