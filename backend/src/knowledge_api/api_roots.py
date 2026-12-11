"""Public root lifecycle and root-trash routes."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import asdict
from typing import Any

from fastapi import APIRouter, Depends, Request, Response
from pydantic import TypeAdapter
from starlette.concurrency import run_in_threadpool

from .api_v2 import _ERROR_RESPONSES, _json_body
from .config import Settings
from .errors import ApiError, ErrorCode
from .guards import device_session
from .schemas import (
    CreateRootRequest,
    ErrorEnvelope,
    GrantCompanionsRequest,
    RenameRootRequest,
    RootInfo,
    RootsResponse,
    SplitRootRequest,
)
from .sync.account_feed import AccountFeedCoordinator
from .sync.split import SplitService
from .sync.policy import NotVisible

_CREATE_ROOT = TypeAdapter(CreateRootRequest)
_RENAME_ROOT = TypeAdapter(RenameRootRequest)
_SPLIT_ROOT = TypeAdapter(SplitRootRequest)
_GRANT_COMPANIONS = TypeAdapter(GrantCompanionsRequest)
_REQUEST_MODELS = (
    CreateRootRequest,
    RenameRootRequest,
    SplitRootRequest,
    GrantCompanionsRequest,
)


def register_root_openapi_schemas(document: dict[str, Any]) -> None:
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


def _root(value: Any) -> RootInfo:
    return RootInfo(**asdict(value))


def _not_found() -> ApiError:
    return ApiError(404, ErrorCode.NOT_FOUND, "No such endpoint")


def _invalid_root() -> ApiError:
    return ApiError(422, ErrorCode.VALIDATION_FAILED, "Invalid root")


def build_roots_router(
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

    authenticated = [
        Depends(device_session),
        Depends(require_api_version),
        Depends(require_sync_enabled),
    ]

    @router.get(
        "/roots",
        response_model=RootsResponse,
        tags=["v2-roots"],
        dependencies=authenticated,
    )
    def list_roots(request: Request) -> RootsResponse:
        roots = request.app.state.root_service.list_roots(
            request.state.user.id,
            request.state.client_revision,
        )
        return RootsResponse(roots=[_root(root) for root in roots])

    @router.get(
        "/roots/trash",
        response_model=RootsResponse,
        tags=["v2-roots"],
        dependencies=authenticated,
    )
    def list_root_trash(request: Request) -> RootsResponse:
        roots = request.app.state.root_service.list_root_trash(request.state.user.id)
        return RootsResponse(roots=[_root(root) for root in roots])

    @router.post(
        "/roots",
        response_model=RootInfo,
        status_code=201,
        responses={200: {"model": RootInfo, "description": "Root already existed"}},
        tags=["v2-roots"],
        dependencies=authenticated,
        openapi_extra=_request_body(CreateRootRequest),
    )
    async def create_root(request: Request, response: Response) -> RootInfo:
        body = await _json_body(request, _CREATE_ROOT, _fields(CreateRootRequest))
        try:
            root, created = await run_in_threadpool(
                request.app.state.root_service.create_root,
                request.state.user.id,
                request.state.device_session.id,
                root_id=body.id,
                name=body.name,
                kind=body.kind,
            )
        except NotVisible:
            raise _not_found() from None
        except ValueError:
            raise _invalid_root() from None
        response.status_code = 201 if created else 200
        return _root(root)

    @router.patch(
        "/roots/{root_id}",
        response_model=RootInfo,
        tags=["v2-roots"],
        dependencies=authenticated,
        openapi_extra=_request_body(RenameRootRequest),
    )
    async def rename_root(root_id: str, request: Request) -> RootInfo:
        body = await _json_body(request, _RENAME_ROOT, _fields(RenameRootRequest))
        try:
            root = await run_in_threadpool(
                request.app.state.root_service.rename_root,
                request.state.user.id,
                root_id,
                body.name,
            )
        except NotVisible:
            raise _not_found() from None
        except ValueError:
            raise _invalid_root() from None
        return _root(root)

    @router.post(
        "/roots/{root_id}/trash",
        status_code=204,
        tags=["v2-roots"],
        dependencies=authenticated,
        responses={409: {"model": ErrorEnvelope, "description": "conflict: a nested root is trashed through its mount"}},
    )
    async def trash_root(root_id: str, request: Request) -> Response:
        try:
            await run_in_threadpool(
                request.app.state.root_service.trash_root,
                request.state.user.id,
                request.state.device_session.id,
                root_id,
            )
        except NotVisible:
            raise _not_found() from None
        return Response(status_code=204)

    @router.post(
        "/roots/{root_id}/restore",
        status_code=204,
        tags=["v2-roots"],
        dependencies=authenticated,
        responses={409: {"model": ErrorEnvelope, "description": "conflict: a nested root is restored through its mount"}},
    )
    async def restore_root(root_id: str, request: Request) -> Response:
        try:
            await run_in_threadpool(
                request.app.state.root_service.restore_root,
                request.state.user.id,
                request.state.device_session.id,
                root_id,
            )
        except NotVisible:
            raise _not_found() from None
        return Response(status_code=204)

    @router.post(
        "/roots/{root_id}/split", response_model=RootInfo, tags=["v2-roots"],
        dependencies=authenticated, openapi_extra=_request_body(SplitRootRequest),
        responses={409: {"model": ErrorEnvelope, "description": "split_busy, too_deep, or conflict"}},
    )
    async def split_root(root_id: str, request: Request) -> RootInfo:
        body = await _json_body(request, _SPLIT_ROOT, _fields(SplitRootRequest))
        state = request.app.state
        service = SplitService(
            state.database, state.clock,
            AccountFeedCoordinator(state.account_feed, state.feed_notifier),
            state.feed_notifier,
        )
        try:
            root = await run_in_threadpool(
                service.split, request.state.user.id, request.state.device_session.id,
                root_id=root_id, node_id=body.node_id,
                new_root_id=body.new_root_id, intent_id=body.intent_id,
            )
        except NotVisible:
            raise _not_found() from None
        except ValueError:
            raise _invalid_root() from None
        return _root(root)

    @router.post(
        "/roots/{root_id}/companions",
        status_code=204,
        tags=["v2-roots"],
        dependencies=authenticated,
        openapi_extra=_request_body(GrantCompanionsRequest),
    )
    async def grant_companions(root_id: str, request: Request) -> Response:
        body = await _json_body(
            request,
            _GRANT_COMPANIONS,
            _fields(GrantCompanionsRequest),
        )
        try:
            await run_in_threadpool(
                request.app.state.share_service.grant_companions,
                request.state.user.id,
                request.state.device_session.id,
                root_id,
                body.root_ids,
            )
        except NotVisible:
            raise _not_found() from None
        return Response(status_code=204)

    return router
