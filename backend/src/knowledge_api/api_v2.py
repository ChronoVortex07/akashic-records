"""Account-authenticated JSON API v2."""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

from fastapi import APIRouter, Depends, Request
from fastapi.exceptions import RequestValidationError
from pydantic import TypeAdapter, ValidationError
from starlette.concurrency import run_in_threadpool

from . import API_REVISION, SERVICE_NAME, SUPPORTED_API_VERSIONS, __version__
from .accounts.models import User
from .accounts.sessions import DeviceSession, SessionError, TokenPair
from .config import Settings
from .client_key import client_key
from .errors import ApiError, ErrorCode
from .guards import device_session, public
from .schemas import (
    ApiInfo,
    AuthorizationCodeGrant,
    CapabilitiesV2,
    Capability,
    ConnectionTestRequest,
    ConnectionTestResponse,
    DeviceAuthInfo,
    DeviceInfo,
    DevicesResponse,
    ErrorEnvelope,
    MeResponse,
    RefreshTokenGrant,
    ServiceInfo,
    SyncInfo,
    TokenRequest,
    TokenResponse,
    UserInfo,
)

_TOKEN_REQUEST = TypeAdapter(TokenRequest)
_CONNECTION_REQUEST = TypeAdapter(ConnectionTestRequest)
_TOKEN_REQUEST_FIELDS = frozenset(AuthorizationCodeGrant.model_fields) | frozenset(
    RefreshTokenGrant.model_fields
)
_CONNECTION_REQUEST_FIELDS = frozenset(ConnectionTestRequest.model_fields)

_TOKEN_REQUEST_SCHEMA = {
    "oneOf": [
        {"$ref": "#/components/schemas/AuthorizationCodeGrant"},
        {"$ref": "#/components/schemas/RefreshTokenGrant"},
    ],
    "discriminator": {
        "propertyName": "grant_type",
        "mapping": {
            "authorization_code": "#/components/schemas/AuthorizationCodeGrant",
            "refresh_token": "#/components/schemas/RefreshTokenGrant",
        },
    },
}

_ERROR_RESPONSES: dict[int | str, dict[str, Any]] = {
    status: {"model": ErrorEnvelope, "description": description}
    for status, description in {
        400: "Unsupported API version or invalid authorization grant",
        401: "Missing, invalid, or revoked device session",
        404: "Resource not found",
        413: "Request body too large",
        415: "Content-Type must be application/json",
        422: "Request body failed validation",
        426: "Client update required",
        429: "Too many requests",
        503: "Service unavailable or request timed out",
    }.items()
}


def _user_info(user: User) -> UserInfo:
    return UserInfo(
        id=user.id,
        email=user.email,
        display_name=user.display_name,
        role=user.role,
    )


def _device_info(session: DeviceSession, current_session_id: str) -> DeviceInfo:
    # Device sessions minted by API v2 always have both values. Treat legacy or
    # corrupt rows as server errors instead of changing the public schema.
    if session.name is None or session.platform is None:
        raise RuntimeError("device session is missing client metadata")
    return DeviceInfo(
        id=session.id,
        name=session.name,
        platform=session.platform,
        created_at=session.created_at,
        last_seen_at=session.last_seen_at,
        current=session.id == current_session_id,
    )


def _token_response(pair: TokenPair) -> TokenResponse:
    return TokenResponse(
        access_token=pair.access_token,
        refresh_token=pair.refresh_token,
        expires_in=pair.expires_in,
        device_session_id=pair.device_session_id,
        user=_user_info(pair.user),
    )


def _now_rfc3339(request: Request) -> str:
    return (
        request.app.state.clock.now()
        .isoformat(timespec="milliseconds")
        .replace("+00:00", "Z")
    )


def _require_json(request: Request) -> None:
    content_type = request.headers.get("content-type", "")
    if content_type.split(";", 1)[0].strip().lower() != "application/json":
        raise ApiError(
            415,
            ErrorCode.UNSUPPORTED_MEDIA_TYPE,
            "Content-Type must be application/json",
        )


def register_v2_openapi_schemas(document: dict[str, Any]) -> None:
    schemas = document.setdefault("components", {}).setdefault("schemas", {})
    for model in (AuthorizationCodeGrant, RefreshTokenGrant):
        schemas[model.__name__] = model.model_json_schema(
            ref_template="#/components/schemas/{model}"
        )


def _safe_validation_errors(
    errors: list[dict[str, Any]], field_names: frozenset[str]
) -> list[dict[str, Any]]:
    safe_errors = []
    for error in errors:
        error_type = str(error.get("type", ""))
        if error_type == "extra_forbidden":
            location = ["body"]
            message = "Unexpected field"
        else:
            raw_location = error.get("loc", ())
            field = next(
                (
                    part
                    for part in reversed(raw_location)
                    if isinstance(part, str) and part in field_names
                ),
                None,
            )
            if error_type in {"union_tag_invalid", "union_tag_not_found"}:
                field = "grant_type" if "grant_type" in field_names else field
            location = [field] if field is not None else ["body"]
            message = "Field required" if error_type == "missing" else "Invalid value"
        safe_errors.append({"loc": location, "msg": message, "type": error_type})
    return safe_errors


async def _json_body(
    request: Request,
    adapter: TypeAdapter[Any],
    field_names: frozenset[str],
) -> Any:
    _require_json(request)
    raw = await request.body()
    try:
        return adapter.validate_json(raw)
    except ValidationError as exc:
        raise RequestValidationError(
            _safe_validation_errors(exc.errors(include_input=False), field_names)
        ) from None


def build_v2_router(
    settings: Settings,
    require_api_version: Callable[[Request], None],
) -> APIRouter:
    router = APIRouter(prefix="/v2", responses=_ERROR_RESPONSES)

    def token_rate_limit(request: Request) -> None:
        if not request.app.state.rate_limiter.allow(f"auth-token:{client_key(request, settings)}", 10, 60):
            raise ApiError(
                429,
                ErrorCode.RATE_LIMITED,
                "Too many token requests",
                headers={"Retry-After": "60"},
            )

    @router.post(
        "/auth/token",
        response_model=TokenResponse,
        tags=["v2"],
        dependencies=[Depends(public), Depends(require_api_version), Depends(token_rate_limit)],
        openapi_extra={
            "requestBody": {
                "required": True,
                "content": {"application/json": {"schema": _TOKEN_REQUEST_SCHEMA}},
            }
        },
    )
    async def token(request: Request) -> TokenResponse:
        body = await _json_body(request, _TOKEN_REQUEST, _TOKEN_REQUEST_FIELDS)
        service = request.app.state.session_service
        try:
            if isinstance(body, AuthorizationCodeGrant):
                pair = await run_in_threadpool(
                    service.exchange_code,
                    code=body.code,
                    code_verifier=body.code_verifier,
                    device_name=body.device_name,
                    platform=body.platform,
                )
            elif isinstance(body, RefreshTokenGrant):
                pair = await run_in_threadpool(service.refresh, body.refresh_token)
            else:  # pragma: no cover - the discriminated adapter is exhaustive
                raise RuntimeError("unsupported token grant")
        except SessionError as exc:
            if exc.code == "session_revoked":
                raise ApiError(
                    401,
                    ErrorCode.SESSION_REVOKED,
                    "Device session has been revoked",
                ) from None
            raise ApiError(
                400,
                ErrorCode.INVALID_GRANT,
                "Authorization grant is invalid or expired",
            ) from None
        return _token_response(pair)

    authenticated_dependencies = [Depends(device_session), Depends(require_api_version)]

    @router.post(
        "/auth/sign-out",
        response_model=dict[str, bool],
        tags=["v2"],
        dependencies=authenticated_dependencies,
    )
    def sign_out(request: Request) -> dict[str, bool]:
        request.app.state.session_service.sign_out(request.state.device_session.id)
        return {"signed_out": True}

    @router.get(
        "/capabilities",
        response_model=CapabilitiesV2,
        response_model_exclude_none=True,
        tags=["v2"],
        dependencies=authenticated_dependencies,
    )
    def capabilities(request: Request) -> CapabilitiesV2:
        session = request.state.device_session
        return CapabilitiesV2(
            service=ServiceInfo(
                name=SERVICE_NAME,
                instance=settings.instance_name,
                version=__version__,
            ),
            api=ApiInfo(version=2, revision=API_REVISION, supported_versions=list(SUPPORTED_API_VERSIONS)),
            capabilities=(
                [
                    Capability(id="connection-test", version=1),
                    Capability(id="accounts", version=1),
                ]
                + ([Capability(id="sync", version=1)] if settings.sync_enabled else [])
            ),
            auth=DeviceAuthInfo(
                user=_user_info(request.state.user),
                device_session_id=session.id,
                device_name=session.name,
            ),
            sync=SyncInfo(url=settings.sync_url) if settings.sync_enabled else None,
        )

    @router.post(
        "/connection-test",
        response_model=ConnectionTestResponse,
        tags=["v2"],
        dependencies=authenticated_dependencies,
        openapi_extra={
            "requestBody": {
                "required": True,
                "content": {"application/json": {"schema": ConnectionTestRequest.model_json_schema()}},
            }
        },
    )
    async def connection_test(request: Request) -> ConnectionTestResponse:
        body = await _json_body(request, _CONNECTION_REQUEST, _CONNECTION_REQUEST_FIELDS)
        return ConnectionTestResponse(
            nonce=body.nonce,
            server_time=_now_rfc3339(request),
            request_id=request.state.request_id,
        )

    @router.get(
        "/me",
        response_model=MeResponse,
        tags=["v2"],
        dependencies=authenticated_dependencies,
    )
    def me(request: Request) -> MeResponse:
        return MeResponse(
            user=_user_info(request.state.user),
            device=_device_info(request.state.device_session, request.state.session_id),
        )

    @router.get(
        "/devices",
        response_model=DevicesResponse,
        tags=["v2"],
        dependencies=authenticated_dependencies,
    )
    def devices(request: Request) -> DevicesResponse:
        sessions = request.app.state.session_service.list_devices(request.state.user.id)
        return DevicesResponse(
            devices=[_device_info(item, request.state.session_id) for item in sessions]
        )

    @router.delete(
        "/devices/{device_id}",
        response_model=dict[str, bool],
        tags=["v2"],
        dependencies=authenticated_dependencies,
    )
    def revoke_device(device_id: str, request: Request) -> dict[str, bool]:
        revoked = request.app.state.session_service.revoke_device(
            actor_user_id=request.state.device_session.user_id,
            device_session_id=device_id,
            reason="revoked_by_user",
        )
        if not revoked:
            raise ApiError(404, ErrorCode.NOT_FOUND, "No such endpoint")
        return {"revoked": True}

    return router
