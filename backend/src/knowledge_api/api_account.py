"""Private placement routes and per-user account-feed catch-up."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import asdict
from typing import Any

from fastapi import APIRouter, Depends, Query, Request, Response
from pydantic import TypeAdapter
from starlette.concurrency import run_in_threadpool

from .api_roots import _not_found, _request_body
from .api_v2 import _ERROR_RESPONSES, _json_body
from .config import Settings
from .errors import ApiError, ErrorCode
from .guards import device_session
from .schemas import (
    AccountFeedEvent,
    AccountFeedPage,
    Placement,
    PlacementsResponse,
    PutPlacementRequest,
    RootInfo,
)
from .sync.policy import NotVisible
from .sync.roots import require_root_revision

_PUT_PLACEMENT = TypeAdapter(PutPlacementRequest)


def register_account_openapi_schemas(document: dict[str, Any]) -> None:
    schemas = document.setdefault("components", {}).setdefault("schemas", {})
    schema = PutPlacementRequest.model_json_schema(
        ref_template="#/components/schemas/{model}"
    )
    schemas.update(schema.pop("$defs", {}))
    schemas[PutPlacementRequest.__name__] = schema


def build_account_sync_router(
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
        "/placements",
        response_model=PlacementsResponse,
        tags=["v2-account"],
        dependencies=authenticated,
    )
    def list_placements(request: Request) -> PlacementsResponse:
        placements = request.app.state.placement_service.list(
            request.state.user.id,
            request.state.client_revision,
        )
        return PlacementsResponse(
            placements=[Placement(**asdict(placement)) for placement in placements]
        )

    @router.put(
        "/placements/{root_id}",
        status_code=204,
        tags=["v2-account"],
        dependencies=authenticated,
        openapi_extra=_request_body(PutPlacementRequest),
    )
    async def put_placement(root_id: str, request: Request) -> Response:
        body = await _json_body(
            request,
            _PUT_PLACEMENT,
            frozenset(PutPlacementRequest.model_fields),
        )
        try:
            await run_in_threadpool(
                request.app.state.placement_service.put,
                request.state.user.id,
                root_id,
                body.path,
            )
        except NotVisible:
            raise _not_found() from None
        except ValueError:
            raise ApiError(
                422,
                ErrorCode.VALIDATION_FAILED,
                "Invalid placement",
            ) from None
        return Response(status_code=204)

    @router.delete(
        "/placements/{root_id}",
        status_code=204,
        tags=["v2-account"],
        dependencies=authenticated,
    )
    async def delete_placement(root_id: str, request: Request) -> Response:
        await run_in_threadpool(
            request.app.state.placement_service.delete,
            request.state.user.id,
            root_id,
        )
        return Response(status_code=204)

    @router.get(
        "/account/feed",
        response_model=AccountFeedPage,
        tags=["v2-account"],
        dependencies=authenticated,
    )
    def account_feed(
        request: Request,
        after: int = Query(default=0, ge=0),
        limit: int = Query(default=500, ge=1, le=500),
    ) -> AccountFeedPage:
        page = request.app.state.account_feed.page(
            request.state.user.id,
            after,
            limit,
            request.state.client_revision,
        )
        with request.app.state.database.connect() as connection:
            for root_id in dict.fromkeys(event.root_id for event in page.events):
                require_root_revision(
                    connection,
                    root_id,
                    request.state.client_revision,
                )
        return AccountFeedPage(
            events=[
                AccountFeedEvent(
                    seq=event.seq,
                    kind=event.kind,
                    root_id=event.root_id,
                    root=(
                        None
                        if event.root is None
                        else RootInfo(**asdict(event.root))
                    ),
                    placement=event.placement,
                )
                for event in page.events
            ],
            cursor=page.cursor,
            reset=page.reset,
        )

    return router
