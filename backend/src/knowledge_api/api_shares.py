"""Device-authenticated whole-vault sharing routes."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import asdict
from typing import Any

from fastapi import APIRouter, Depends, Request, Response
from pydantic import TypeAdapter
from starlette.concurrency import run_in_threadpool

from .api_sync import _fields, _not_found, _request_body, _vault
from .api_v2 import _ERROR_RESPONSES, _json_body
from .config import Settings
from .errors import ApiError, ErrorCode
from .guards import device_session
from .schemas import (
    AcceptInvitationResponse,
    ErrorEnvelope,
    Invitation,
    InvitationsResponse,
    InviteRequest,
    InviteResponse,
    PeopleView,
    Person,
    SetRoleRequest,
)
from .sync.policy import NotVisible
from .sync.sync_client import SyncUnavailable

_INVITE = TypeAdapter(InviteRequest)
_SET_ROLE = TypeAdapter(SetRoleRequest)
_INHERITED_RESPONSE = {409: {"model": ErrorEnvelope, "description": "Role inherited from a folder above"}}


def register_shares_openapi_schemas(document: dict[str, Any]) -> None:
    schemas = document.setdefault("components", {}).setdefault("schemas", {})
    for model in (InviteRequest, SetRoleRequest):
        schema = model.model_json_schema(ref_template="#/components/schemas/{model}")
        schemas.update(schema.pop("$defs", {}))
        schemas[model.__name__] = schema


def build_shares_router(settings: Settings, require_api_version: Callable[[Request], None]) -> APIRouter:
    router = APIRouter(prefix="/v2", tags=["v2-sharing"], responses=_ERROR_RESPONSES)

    def require_sync_enabled() -> None:
        if not settings.sync_enabled:
            raise ApiError(404, ErrorCode.SYNC_DISABLED, "Sync is not configured on this server")

    def invite_rate_limit(request: Request) -> None:
        if not request.app.state.rate_limiter.allow(
            f"sync-invitations:{request.state.user.id}", 20, 3600,
        ):
            raise ApiError(429, ErrorCode.RATE_LIMITED, "Too many sync requests", headers={"Retry-After": "3600"})

    authenticated = [Depends(device_session), Depends(require_api_version), Depends(require_sync_enabled)]

    def call(request: Request, method: str, *args: Any, mutation: bool = True) -> Any:
        service = request.app.state.share_service
        principal = (request.state.user.id, request.state.device_session.id) if mutation else (request.state.user.id,)
        try:
            return getattr(service, method)(*principal, *args)
        except NotVisible:
            raise _not_found() from None
        except SyncUnavailable:
            raise ApiError(503, ErrorCode.SYNC_UNAVAILABLE, "Sync service is temporarily unavailable") from None

    @router.get("/vaults/{vault_id}/people", response_model=PeopleView, dependencies=authenticated)
    def people(vault_id: str, request: Request) -> PeopleView:
        return PeopleView(**asdict(call(request, "people", vault_id, mutation=False)))

    @router.post(
        "/vaults/{vault_id}/invitations", status_code=202, response_model=InviteResponse,
        dependencies=[*authenticated, Depends(invite_rate_limit)],
        openapi_extra=_request_body(InviteRequest),
    )
    async def invite(vault_id: str, request: Request) -> InviteResponse:
        body = await _json_body(request, _INVITE, _fields(InviteRequest))
        await run_in_threadpool(
            call,
            request,
            "invite",
            vault_id,
            body.email,
            body.role,
            body.with_roots,
        )
        return InviteResponse()

    @router.delete("/vaults/{vault_id}/invitations/{invitation_id}", status_code=204, dependencies=authenticated)
    def withdraw(vault_id: str, invitation_id: str, request: Request) -> Response:
        call(request, "withdraw", vault_id, invitation_id)
        return Response(status_code=204)

    @router.put(
        "/vaults/{vault_id}/people/{user_id}", response_model=Person, dependencies=authenticated,
        responses=_INHERITED_RESPONSE,
        openapi_extra=_request_body(SetRoleRequest),
    )
    async def set_role(vault_id: str, user_id: str, request: Request) -> Person:
        body = await _json_body(request, _SET_ROLE, _fields(SetRoleRequest))
        person = await run_in_threadpool(call, request, "set_role", vault_id, user_id, body.role)
        return Person(**asdict(person))

    @router.delete("/vaults/{vault_id}/people/{user_id}", status_code=204, dependencies=authenticated, responses=_INHERITED_RESPONSE)
    def remove(vault_id: str, user_id: str, request: Request) -> Response:
        call(request, "remove", vault_id, user_id)
        return Response(status_code=204)

    @router.post("/vaults/{vault_id}/leave", status_code=204, dependencies=authenticated, responses=_INHERITED_RESPONSE)
    def leave(vault_id: str, request: Request) -> Response:
        call(request, "leave", vault_id)
        return Response(status_code=204)

    @router.get("/invitations", response_model=InvitationsResponse, dependencies=authenticated)
    def my_invitations(request: Request) -> InvitationsResponse:
        return InvitationsResponse(invitations=[
            Invitation(**asdict(item))
            for item in call(request, "my_invitations", request.state.client_revision, mutation=False)
        ])

    @router.post("/invitations/{id}/accept", response_model=AcceptInvitationResponse, dependencies=authenticated)
    def accept(id: str, request: Request) -> AcceptInvitationResponse:
        return AcceptInvitationResponse(vault=_vault(call(request, "accept", id)))

    @router.post("/invitations/{id}/decline", status_code=204, dependencies=authenticated)
    def decline(id: str, request: Request) -> Response:
        call(request, "decline", id)
        return Response(status_code=204)

    return router
