"""Public account-authenticated JSON routes for notes synchronization."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import asdict, dataclass
from typing import Annotated, Any

from fastapi import APIRouter, Depends, Query, Request, Response
from pydantic import TypeAdapter
from starlette.concurrency import run_in_threadpool

from .api_v2 import _ERROR_RESPONSES, _json_body
from .config import Settings
from .errors import ApiError, ErrorCode
from .guards import device_session
from .schemas import (
    ApplyOpsRequest,
    ApplyOpsResponse,
    CreateVaultRequest,
    CreateVaultResponse,
    EmptyTrashRequest,
    EmptyTrashResponse,
    FeedEvent,
    FeedPage,
    NodeView,
    OpResult,
    PassGrant,
    PassesRequest,
    PassesResponse,
    RestoreVersionRequest,
    RestoreVersionResponse,
    TrashEntry,
    TrashResponse,
    TreeOp,
    TreeSnapshot,
    VaultInfo,
    VaultsResponse,
    VersionInfo,
    VersionsResponse,
    VersionTextResponse,
)
from .sync.models import TreeOp as DomainTreeOp
from .sync.policy import NotVisible, Permission, require_node
from .sync.sync_client import SyncUnavailable

_CREATE_VAULT = TypeAdapter(CreateVaultRequest)
_APPLY_OPS = TypeAdapter(ApplyOpsRequest)
_EMPTY_TRASH = TypeAdapter(EmptyTrashRequest)
_PASSES = TypeAdapter(PassesRequest)
_RESTORE_VERSION = TypeAdapter(RestoreVersionRequest)

_REQUEST_MODELS = (
    CreateVaultRequest,
    ApplyOpsRequest,
    EmptyTrashRequest,
    PassesRequest,
    RestoreVersionRequest,
)


def register_sync_openapi_schemas(document: dict[str, Any]) -> None:
    """Register manually parsed request models as ordinary OpenAPI components."""

    schemas = document.setdefault("components", {}).setdefault("schemas", {})
    for model in _REQUEST_MODELS:
        schema = model.model_json_schema(ref_template="#/components/schemas/{model}")
        schemas.update(schema.pop("$defs", {}))
        schemas[model.__name__] = schema


def _request_body(model: type[Any]) -> dict[str, Any]:
    return {
        "requestBody": {
            "required": True,
            "content": {
                "application/json": {
                    "schema": {"$ref": f"#/components/schemas/{model.__name__}"}
                }
            },
        }
    }


def _fields(model: type[Any]) -> frozenset[str]:
    return frozenset(model.model_fields)


def _not_found() -> ApiError:
    return ApiError(404, ErrorCode.NOT_FOUND, "No such endpoint")


def _node(value: Any) -> NodeView:
    return NodeView(**asdict(value))


def _vault(value: Any) -> VaultInfo:
    return VaultInfo(**asdict(value))


def _op_result(value: Any) -> OpResult:
    return OpResult(
        op_id=value.op_id,
        status=value.status,
        node=None if value.node is None else _node(value.node),
    )


@dataclass(frozen=True)
class _SnapshotUndo:
    version_id: str | None
    last_snapshot_at: str | None
    last_snapshot_sha256: str | None
    pending_editors_json: str
    blob_sha256: str | None
    blob_existed: bool


def _snapshot_before_restore(request: Request, node_id: str) -> _SnapshotUndo:
    documents = request.app.state.documents
    database = request.app.state.database
    session = request.state.device_session
    with database.connect() as connection:
        connection.execute("BEGIN IMMEDIATE")
        row = connection.execute(
            """SELECT last_snapshot_at, last_snapshot_sha256,
                      pending_editors_json
               FROM documents WHERE node_id = ?""",
            (node_id,),
        ).fetchone()
        if row is None:
            raise NotVisible()
        existing_blobs = {
            item[0] for item in connection.execute("SELECT sha256 FROM blobs")
        }
        version_id = documents.snapshot(
            connection,
            node_id,
            "before-restore",
            author_user_id=session.user_id,
            session_id=session.id,
        )
        blob_sha256 = None
        blob_existed = False
        if version_id is not None:
            blob_sha256 = connection.execute(
                "SELECT sha256 FROM versions WHERE id = ?", (version_id,)
            ).fetchone()[0]
            blob_existed = blob_sha256 in existing_blobs
        return _SnapshotUndo(
            version_id=version_id,
            last_snapshot_at=row["last_snapshot_at"],
            last_snapshot_sha256=row["last_snapshot_sha256"],
            pending_editors_json=row["pending_editors_json"],
            blob_sha256=blob_sha256,
            blob_existed=bool(blob_existed),
        )


def _undo_snapshot(request: Request, node_id: str, undo: _SnapshotUndo) -> None:
    if undo.version_id is None:
        return
    with request.app.state.database.connect() as connection:
        connection.execute("BEGIN IMMEDIATE")
        connection.execute("DELETE FROM versions WHERE id = ?", (undo.version_id,))
        connection.execute(
            """UPDATE documents
               SET last_snapshot_at = ?, last_snapshot_sha256 = ?,
                   pending_editors_json = ?
               WHERE node_id = ?""",
            (
                undo.last_snapshot_at,
                undo.last_snapshot_sha256,
                undo.pending_editors_json,
                node_id,
            ),
        )
        if undo.blob_sha256 is not None and not undo.blob_existed:
            connection.execute(
                """DELETE FROM blobs
                   WHERE sha256 = ?
                     AND NOT EXISTS (
                         SELECT 1 FROM versions WHERE sha256 = ?
                     )""",
                (undo.blob_sha256, undo.blob_sha256),
            )


def _restore_version(
    request: Request,
    node_id: str,
    version_id: str,
) -> RestoreVersionResponse:
    user_id = request.state.user.id
    session = request.state.device_session
    database = request.app.state.database
    documents = request.app.state.documents
    with database.connect() as connection:
        require_node(connection, user_id, node_id, Permission.RESTORE)
    version_text = documents.version_text(user_id, node_id, version_id)

    undo = _snapshot_before_restore(request, node_id)
    try:
        request.app.state.sync_client.replace_text(node_id, version_text)
    except SyncUnavailable:
        _undo_snapshot(request, node_id, undo)
        raise ApiError(
            503,
            ErrorCode.SYNC_UNAVAILABLE,
            "Sync service is temporarily unavailable",
        ) from None

    with database.connect() as connection:
        connection.execute("BEGIN IMMEDIATE")
        documents.snapshot(
            connection,
            node_id,
            "restored",
            author_user_id=user_id,
            session_id=session.id,
        )
        request.app.state.audit_log.record(
            connection,
            action="version.restored",
            actor_user_id=user_id,
            device_session_id=session.id,
            target_type="version",
            target_id=version_id,
        )
    return RestoreVersionResponse(restored=True)


def build_sync_router(
    settings: Settings,
    require_api_version: Callable[[Request], None],
) -> APIRouter:
    router = APIRouter(prefix="/v2", responses=_ERROR_RESPONSES)

    def require_sync_enabled() -> None:
        if not settings.sync_enabled:
            raise ApiError(
                404,
                ErrorCode.SYNC_DISABLED,
                "Sync is not configured on this server",
            )

    def rate_limit(request: Request, kind: str, limit: int) -> None:
        session_id = request.state.device_session.id
        if not request.app.state.rate_limiter.allow(
            f"sync-{kind}:{session_id}", limit, 60
        ):
            raise ApiError(
                429,
                ErrorCode.RATE_LIMITED,
                "Too many sync requests",
                headers={"Retry-After": "60"},
            )

    def ops_rate_limit(request: Request) -> None:
        rate_limit(request, "ops", 120)

    def passes_rate_limit(request: Request) -> None:
        rate_limit(request, "passes", 600)

    def restore_rate_limit(request: Request) -> None:
        rate_limit(request, "restore", 30)

    authenticated = [
        Depends(device_session),
        Depends(require_api_version),
        Depends(require_sync_enabled),
    ]

    @router.get(
        "/vaults",
        response_model=VaultsResponse,
        tags=["v2-sync"],
        dependencies=authenticated,
    )
    def list_vaults(request: Request) -> VaultsResponse:
        vaults = request.app.state.tree_service.list_vaults(request.state.user.id)
        return VaultsResponse(vaults=[_vault(item) for item in vaults])

    @router.post(
        "/vaults",
        response_model=CreateVaultResponse,
        status_code=201,
        tags=["v2-sync"],
        dependencies=authenticated,
        openapi_extra=_request_body(CreateVaultRequest),
    )
    async def create_vault(request: Request, response: Response) -> CreateVaultResponse:
        body = await _json_body(
            request, _CREATE_VAULT, _fields(CreateVaultRequest)
        )
        service = request.app.state.tree_service
        user_id = request.state.user.id
        existed = any(
            vault.id == body.id
            for vault in await run_in_threadpool(service.list_vaults, user_id)
        )
        try:
            vault = await run_in_threadpool(
                service.create_vault,
                user_id,
                request.state.device_session.id,
                body.id,
                body.name,
            )
        except NotVisible:
            raise _not_found() from None
        response.status_code = 200 if existed else 201
        return CreateVaultResponse(vault=_vault(vault))

    @router.get(
        "/vaults/{vault_id}/tree",
        response_model=TreeSnapshot,
        tags=["v2-sync"],
        dependencies=authenticated,
    )
    def get_tree(vault_id: str, request: Request) -> TreeSnapshot:
        try:
            snapshot = request.app.state.tree_service.get_tree(
                request.state.user.id, vault_id
            )
        except NotVisible:
            raise _not_found() from None
        return TreeSnapshot(
            seq=snapshot.seq,
            nodes=[_node(item) for item in snapshot.nodes],
        )

    @router.post(
        "/vaults/{vault_id}/ops",
        response_model=ApplyOpsResponse,
        tags=["v2-sync"],
        dependencies=[*authenticated, Depends(ops_rate_limit)],
        openapi_extra=_request_body(ApplyOpsRequest),
    )
    async def apply_ops(vault_id: str, request: Request) -> ApplyOpsResponse:
        body = await _json_body(request, _APPLY_OPS, _fields(ApplyOpsRequest))
        if len(body.ops) > 100:
            raise ApiError(
                422,
                ErrorCode.TOO_MANY_IDS,
                "At most 100 operations may be submitted at once",
            )
        ops = [DomainTreeOp(**item.model_dump()) for item in body.ops]
        try:
            results = await run_in_threadpool(
                request.app.state.tree_service.apply_ops,
                request.state.user.id,
                request.state.device_session.id,
                vault_id,
                ops,
            )
        except NotVisible:
            raise _not_found() from None
        return ApplyOpsResponse(results=[_op_result(item) for item in results])

    @router.get(
        "/vaults/{vault_id}/feed",
        response_model=FeedPage,
        tags=["v2-sync"],
        dependencies=authenticated,
    )
    def feed(
        vault_id: str,
        request: Request,
        after: Annotated[int, Query(ge=0)] = 0,
        limit: Annotated[int, Query(ge=1, le=500)] = 500,
    ) -> FeedPage:
        try:
            page = request.app.state.tree_service.feed(
                request.state.user.id, vault_id, after, limit
            )
        except NotVisible:
            raise _not_found() from None
        return FeedPage(
            events=[
                FeedEvent(
                    seq=item.seq,
                    kind=item.kind,
                    node_id=item.node_id,
                    node=None if item.node is None else _node(item.node),
                )
                for item in page.events
            ],
            last_seq=page.last_seq,
            reset=page.reset,
        )

    @router.get(
        "/vaults/{vault_id}/trash",
        response_model=TrashResponse,
        tags=["v2-sync"],
        dependencies=authenticated,
    )
    def list_trash(vault_id: str, request: Request) -> TrashResponse:
        try:
            entries = request.app.state.tree_service.list_trash(
                request.state.user.id, vault_id
            )
        except NotVisible:
            raise _not_found() from None
        return TrashResponse(entries=[TrashEntry(**asdict(item)) for item in entries])

    @router.post(
        "/vaults/{vault_id}/trash/empty",
        response_model=EmptyTrashResponse,
        tags=["v2-sync"],
        dependencies=authenticated,
        openapi_extra=_request_body(EmptyTrashRequest),
    )
    async def empty_trash(vault_id: str, request: Request) -> EmptyTrashResponse:
        await _json_body(request, _EMPTY_TRASH, _fields(EmptyTrashRequest))
        try:
            purged = await run_in_threadpool(
                request.app.state.tree_service.empty_trash,
                request.state.user.id,
                request.state.device_session.id,
                vault_id,
            )
        except NotVisible:
            raise _not_found() from None
        return EmptyTrashResponse(purged=purged)

    @router.post(
        "/passes",
        response_model=PassesResponse,
        tags=["v2-sync"],
        dependencies=[*authenticated, Depends(passes_rate_limit)],
        openapi_extra=_request_body(PassesRequest),
    )
    async def issue_passes(request: Request) -> PassesResponse:
        body = await _json_body(request, _PASSES, _fields(PassesRequest))
        if len(body.node_ids) > 200:
            raise ApiError(
                422,
                ErrorCode.TOO_MANY_IDS,
                "At most 200 node ids may be submitted at once",
            )
        grants = await run_in_threadpool(
            request.app.state.pass_service.issue_batch,
            request.state.user.id,
            request.state.device_session.id,
            body.node_ids,
        )
        return PassesResponse(
            passes=[
                PassGrant.model_validate(
                    {
                        "node_id": grant.node_id,
                        "pass": grant.token,
                        "mode": grant.mode,
                        "expires_in": grant.expires_in,
                    }
                )
                for grant in grants
            ]
        )

    @router.get(
        "/notes/{node_id}/versions",
        response_model=VersionsResponse,
        tags=["v2-sync"],
        dependencies=authenticated,
    )
    def list_versions(node_id: str, request: Request) -> VersionsResponse:
        try:
            versions = request.app.state.documents.list_versions(
                request.state.user.id, node_id
            )
        except NotVisible:
            raise _not_found() from None
        return VersionsResponse(
            versions=[VersionInfo(**asdict(item)) for item in versions]
        )

    @router.get(
        "/notes/{node_id}/versions/{version_id}",
        response_model=VersionTextResponse,
        tags=["v2-sync"],
        dependencies=authenticated,
    )
    def version_text(
        node_id: str, version_id: str, request: Request
    ) -> VersionTextResponse:
        try:
            text = request.app.state.documents.version_text(
                request.state.user.id, node_id, version_id
            )
        except NotVisible:
            raise _not_found() from None
        return VersionTextResponse(text=text)

    @router.post(
        "/notes/{node_id}/versions/{version_id}/restore",
        response_model=RestoreVersionResponse,
        tags=["v2-sync"],
        dependencies=[*authenticated, Depends(restore_rate_limit)],
        openapi_extra=_request_body(RestoreVersionRequest),
    )
    async def restore_version(
        node_id: str, version_id: str, request: Request
    ) -> RestoreVersionResponse:
        await _json_body(
            request, _RESTORE_VERSION, _fields(RestoreVersionRequest)
        )
        try:
            return await run_in_threadpool(
                _restore_version, request, node_id, version_id
            )
        except NotVisible:
            raise _not_found() from None

    return router
