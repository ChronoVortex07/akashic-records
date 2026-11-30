"""Application factory for knowledge-api v1 (Phase 0)."""

from __future__ import annotations

import logging
from datetime import UTC, datetime
from typing import Any

from fastapi import APIRouter, Depends, FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import Response
from pydantic import ValidationError
from starlette.exceptions import HTTPException as StarletteHTTPException

from . import API_REVISION, API_VERSION, API_VERSION_HEADER, SERVICE_NAME, SUPPORTED_API_VERSIONS, __version__
from .config import Settings
from .errors import ApiError, ErrorCode, error_body
from .middleware import BodyLimitMiddleware, RequestContextMiddleware, TimeoutMiddleware
from .schemas import (
    ApiInfo,
    AuthInfo,
    CapabilitiesResponse,
    Capability,
    ConnectionTestRequest,
    ConnectionTestResponse,
    ErrorEnvelope,
    HealthResponse,
    PluginEntry,
    PluginsResponse,
    PublishedRelease,
    ServiceInfo,
)
from .releases import ReleaseStore
from .tokens import Principal, TokenStore, TokenStoreError

_log = logging.getLogger("knowledge_api")

CAPABILITIES = (Capability(id="connection-test", version=1), Capability(id="plugin-updates", version=1))

_ERROR_RESPONSES: dict[int | str, dict[str, Any]] = {
    status: {"model": ErrorEnvelope, "description": desc}
    for status, desc in {
        400: "Unsupported API version or malformed request",
        401: "Missing or invalid bearer token",
        413: "Request body too large",
        415: "Content-Type must be application/json",
        422: "Request body failed validation",
        503: "Token store unavailable or request timed out",
    }.items()
}


def _rid(request: Request) -> str:
    return getattr(request.state, "request_id", "req_unknown")


def _json_error(
    request: Request, status: int, code: ErrorCode, message: str, headers: dict[str, str] | None = None, **extra: Any
) -> Response:
    return Response(
        content=error_body(code, message, _rid(request), **extra),
        status_code=status,
        headers=headers,
        media_type="application/json",
    )


def _now_rfc3339() -> str:
    return datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def build_fastapi(settings: Settings, store: TokenStore, releases: ReleaseStore | None = None) -> FastAPI:
    releases = releases or ReleaseStore(settings.releases_dir)
    api = FastAPI(
        title="knowledge-api",
        version=__version__,
        summary="Learning Suite knowledge service — Phase 0 connection foundation",
        docs_url="/docs" if settings.expose_docs else None,
        redoc_url=None,
        openapi_url="/openapi.json" if settings.expose_docs else None,
    )

    # --- error rendering ------------------------------------------------------------

    @api.exception_handler(ApiError)
    async def _api_error(request: Request, exc: ApiError) -> Response:
        return _json_error(request, exc.status, exc.code, exc.message, exc.headers or None, **exc.extra)

    @api.exception_handler(RequestValidationError)
    async def _validation_error(request: Request, exc: RequestValidationError) -> Response:
        return _validation_response(request, exc.errors())

    @api.exception_handler(StarletteHTTPException)
    async def _http_error(request: Request, exc: StarletteHTTPException) -> Response:
        mapping = {
            404: (ErrorCode.NOT_FOUND, "No such endpoint"),
            405: (ErrorCode.METHOD_NOT_ALLOWED, "Method not allowed for this endpoint"),
            413: (ErrorCode.PAYLOAD_TOO_LARGE, f"Request body exceeds {settings.max_body_bytes} bytes"),
        }
        code, message = mapping.get(exc.status_code, (ErrorCode.BAD_REQUEST, "Request could not be processed"))
        return _json_error(request, exc.status_code, code, message, getattr(exc, "headers", None))

    @api.exception_handler(Exception)
    async def _unhandled(request: Request, exc: Exception) -> Response:
        return _json_error(request, 500, ErrorCode.INTERNAL_ERROR, "Internal server error")

    # --- dependencies ---------------------------------------------------------------

    def require_principal(request: Request) -> Principal:
        header = request.headers.get("authorization")
        if not header:
            raise ApiError(
                401, ErrorCode.AUTH_MISSING, "Bearer token required", headers={"WWW-Authenticate": "Bearer"}
            )
        scheme, _, credential = header.partition(" ")
        credential = credential.strip()
        if scheme.lower() != "bearer" or not credential:
            raise ApiError(
                401,
                ErrorCode.AUTH_INVALID,
                "Authorization header must be 'Bearer <token>'",
                headers={"WWW-Authenticate": 'Bearer error="invalid_request"'},
            )
        try:
            principal = store.authenticate(credential)
        except TokenStoreError:
            _log.error("token store unavailable", extra={"request_id": _rid(request)})
            raise ApiError(503, ErrorCode.AUTH_UNAVAILABLE, "Authentication is temporarily unavailable") from None
        if principal is None:
            raise ApiError(
                401,
                ErrorCode.AUTH_INVALID,
                "Token is invalid or has been revoked",
                headers={"WWW-Authenticate": 'Bearer error="invalid_token"'},
            )
        request.state.token_id = principal.token_id  # picked up by the access log
        return principal

    def require_api_version(request: Request) -> None:
        requested = request.headers.get(API_VERSION_HEADER)
        if requested is None:
            return
        try:
            version = int(requested.strip())
        except ValueError:
            version = None
        if version not in SUPPORTED_API_VERSIONS:
            raise ApiError(
                400,
                ErrorCode.UNSUPPORTED_API_VERSION,
                f"API version {requested[:16]!r} is not supported by this server",
                extra={"supported_versions": list(SUPPORTED_API_VERSIONS)},
            )

    # --- routes ---------------------------------------------------------------------

    @api.get("/healthz", response_model=HealthResponse, tags=["health"])
    async def healthz() -> HealthResponse:
        """Liveness only. Deliberately carries no version, instance or configuration details."""
        return HealthResponse(status="ok")

    # Auth runs before the version check so unauthenticated callers learn nothing else.
    v1 = APIRouter(
        prefix="/v1",
        dependencies=[Depends(require_principal), Depends(require_api_version)],
        responses=_ERROR_RESPONSES,
    )

    @v1.get("/capabilities", response_model=CapabilitiesResponse, tags=["v1"])
    async def capabilities(principal: Principal = Depends(require_principal)) -> CapabilitiesResponse:
        return CapabilitiesResponse(
            service=ServiceInfo(name=SERVICE_NAME, instance=settings.instance_name, version=__version__),
            api=ApiInfo(version=API_VERSION, revision=API_REVISION, supported_versions=list(SUPPORTED_API_VERSIONS)),
            capabilities=list(CAPABILITIES),
            auth=AuthInfo(token_id=principal.token_id, token_name=principal.token_name),
        )

    @v1.post(
        "/connection-test",
        response_model=ConnectionTestResponse,
        tags=["v1"],
        openapi_extra={
            "requestBody": {
                "required": True,
                "content": {"application/json": {"schema": ConnectionTestRequest.model_json_schema()}},
            }
        },
    )
    async def connection_test(request: Request) -> ConnectionTestResponse:
        """Authenticated round trip. Echoes the nonce; persists nothing; never echoes credentials.

        The body is parsed here rather than as a FastAPI body parameter so that the auth
        dependency always runs first: an unauthenticated caller gets 401, never a 422 that
        would reveal the request schema.
        """
        content_type = request.headers.get("content-type", "")
        if content_type.split(";")[0].strip().lower() != "application/json":
            raise ApiError(415, ErrorCode.UNSUPPORTED_MEDIA_TYPE, "Content-Type must be application/json")
        raw = await request.body()
        try:
            body = ConnectionTestRequest.model_validate_json(raw)
        except ValidationError as exc:
            raise RequestValidationError(exc.errors(include_input=False)) from None
        return ConnectionTestResponse(nonce=body.nonce, server_time=_now_rfc3339(), request_id=_rid(request))

    @v1.get("/plugins", response_model=PluginsResponse, tags=["v1"])
    async def plugins() -> PluginsResponse:
        """Current signed release of each suite plugin. Clients verify signatures; the server cannot sign."""
        return PluginsResponse(
            plugins=[
                PluginEntry(
                    id=r.plugin_id,
                    current=PublishedRelease(
                        release_id=r.release_id, seq=r.seq, release_json=r.release_json, signature=r.signature
                    ),
                )
                for r in releases.current()
            ]
        )

    @v1.get(
        "/plugins/{plugin_id}/releases/{release_id}/files/{name}",
        tags=["v1"],
        response_class=Response,
        responses={200: {"content": {"application/octet-stream": {}}, "description": "File bytes, verbatim"}},
    )
    async def plugin_file(plugin_id: str, release_id: str, name: str) -> Response:
        """One allowlisted file (manifest.json, main.js, styles.css) of a published, unyanked release."""
        data = releases.file_bytes(plugin_id, release_id, name)
        if data is None:
            raise ApiError(404, ErrorCode.NOT_FOUND, "No such release file")
        return Response(content=data, media_type="application/octet-stream")

    api.include_router(v1)
    return api


def _validation_response(request: Request, errors: Any) -> Response:
    # Locations and messages only: input values are never echoed back.
    details = [
        {"loc": [p for p in err.get("loc", ()) if isinstance(p, str | int)], "msg": str(err.get("msg", ""))[:200]}
        for err in list(errors)[:20]
    ]
    return _json_error(request, 422, ErrorCode.VALIDATION_FAILED, "Request body failed validation", details=details)


def create_app(settings: Settings, store: TokenStore | None = None):
    """Return the ASGI application (FastAPI wrapped in the outer middleware)."""
    store = store or TokenStore(settings.tokens_file)
    api = build_fastapi(settings, store, ReleaseStore(settings.releases_dir))
    app = RequestContextMiddleware(
        TimeoutMiddleware(BodyLimitMiddleware(api, settings.max_body_bytes), settings.request_timeout_s)
    )
    app.fastapi = api  # type: ignore[attr-defined]  # exposed for OpenAPI export and tests
    app.token_store = store  # type: ignore[attr-defined]
    return app
