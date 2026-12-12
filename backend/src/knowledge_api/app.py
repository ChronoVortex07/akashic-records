"""Application factory for the versioned knowledge API."""

from __future__ import annotations

import asyncio
import logging
import re
from contextlib import asynccontextmanager
from datetime import UTC, datetime
from typing import Any

import httpx2
from fastapi import APIRouter, Depends, FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import Response
from pydantic import ValidationError
from starlette.exceptions import HTTPException as StarletteHTTPException
from starlette.concurrency import run_in_threadpool
from starlette.staticfiles import StaticFiles

from . import API_REVISION, API_VERSION, API_VERSION_HEADER, SERVICE_NAME, SUPPORTED_API_VERSIONS, __version__
from .accounts.email_codes import EmailCodes
from .accounts.mailer import BackgroundMailer, Mailer, build_mailer
from .accounts.oidc import OidcRegistry, load_providers
from .accounts.service import AccountService
from .accounts.sessions import SessionService
from .api_v2 import build_v2_router, register_v2_openapi_schemas
from .api_account import build_account_sync_router, register_account_openapi_schemas
from .api_files import build_file_router, register_file_openapi_schemas
from .api_roots import build_roots_router, register_root_openapi_schemas
from .api_sync import build_sync_router, register_sync_openapi_schemas
from .api_shares import build_shares_router, register_shares_openapi_schemas
from .audit import AuditLog
from .clock import Clock, SystemClock
from .config import Settings
from .credentials import load_secret_key
from .db import Database
from .errors import ApiError, ErrorCode, error_body
from .feed_mux import build_feed_mux_router
from .feed_ws import FeedSockets, build_feed_ws_router
from .guards import WebSessionRequired, public
from .middleware import (
    AdminConcealmentMiddleware,
    BodyLimitMiddleware,
    RequestContextMiddleware,
    SyncObservationMiddleware,
    TimeoutMiddleware,
)
from .ratelimit import RateLimiter
from .schemas import (
    ApiInfo,
    AuthInfo,
    CapabilitiesResponse,
    Capability,
    ConnectionTestRequest,
    ConnectionTestResponse,
    ErrorEnvelope,
    HealthResponse,
    ServiceInfo,
)
from .tokens import Principal, TokenStore, TokenStoreError
from .sync.blobs import LocalBlobStore
from .sync.account_feed import AccountFeed, AccountFeedCoordinator
from .sync.documents import DocumentService
from .sync.feed_notify import FeedNotifier
from .sync.files import FileService
from .sync.kicks import KickDrainMiddleware, LocalKickTarget, drain_kicks
from .sync.maintenance import run_maintenance
from .sync.passes import PassIssuer, PassService, load_pass_keys
from .sync.placements import PlacementService
from .sync.roots import RootService
from .sync.sync_client import SyncClient, UnixSyncClient
from .sync.staging import StagingStore
from .sync.tree import TreeService
from .sync.shares import ShareService
from .web.account_pages import build_account_router
from .web.admin_pages import build_admin_router
from .web.auth_pages import build_auth_router
from .web.security import WEB_ROOT, error_page, html_headers, is_html_path

_log = logging.getLogger("knowledge_api")

CAPABILITIES = (Capability(id="connection-test", version=1),)


class _LocalKickTargets:
    def __init__(self, *targets: LocalKickTarget) -> None:
        self._targets = targets

    def close_matching(self, kind: str, target_id: str) -> None:
        for target in self._targets:
            target.close_matching(kind, target_id)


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


def build_fastapi(
    settings: Settings,
    store: TokenStore,
    *,
    account_service: AccountService | None = None,
    session_service: SessionService | None = None,
    rate_limiter: RateLimiter | None = None,
    clock: Clock | None = None,
    lifespan: Any = None,
) -> FastAPI:
    api = FastAPI(
        title="knowledge-api",
        version=__version__,
        summary="Akashic Records knowledge service — Phase 0 connection foundation",
        docs_url="/docs" if settings.expose_docs else None,
        redoc_url=None,
        openapi_url="/openapi.json" if settings.expose_docs else None,
        lifespan=lifespan,
    )
    api.state.account_service = account_service
    api.state.session_service = session_service
    api.state.rate_limiter = rate_limiter
    api.state.clock = clock if clock is not None else SystemClock()

    # --- error rendering ------------------------------------------------------------

    @api.exception_handler(ApiError)
    async def _api_error(request: Request, exc: ApiError) -> Response:
        if is_html_path(request.url.path):
            return error_page(exc.status)
        return _json_error(request, exc.status, exc.code, exc.message, exc.headers or None, **exc.extra)

    @api.exception_handler(RequestValidationError)
    async def _validation_error(request: Request, exc: RequestValidationError) -> Response:
        if is_html_path(request.url.path):
            return error_page(400)
        return _validation_response(request, exc.errors())

    @api.exception_handler(WebSessionRequired)
    async def _web_session_required(request: Request, exc: WebSessionRequired) -> Response:
        return html_headers(Response(status_code=303, headers={"Location": "/auth/start?client=web"}))

    @api.exception_handler(StarletteHTTPException)
    async def _http_error(request: Request, exc: StarletteHTTPException) -> Response:
        if is_html_path(request.url.path):
            return error_page(exc.status_code)
        mapping = {
            404: (ErrorCode.NOT_FOUND, "No such endpoint"),
            405: (ErrorCode.METHOD_NOT_ALLOWED, "Method not allowed for this endpoint"),
            413: (ErrorCode.PAYLOAD_TOO_LARGE, f"Request body exceeds {settings.max_body_bytes} bytes"),
        }
        code, message = mapping.get(exc.status_code, (ErrorCode.BAD_REQUEST, "Request could not be processed"))
        return _json_error(request, exc.status_code, code, message, getattr(exc, "headers", None))

    @api.exception_handler(Exception)
    async def _unhandled(request: Request, exc: Exception) -> Response:
        if is_html_path(request.url.path):
            return error_page(500)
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

    # --- routes ---------------------------------------------------------------------

    @api.get(
        "/healthz",
        response_model=HealthResponse,
        tags=["health"],
        dependencies=[Depends(public)],
    )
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

    api.include_router(v1)
    api.include_router(build_v2_router(settings, require_api_version))
    api.include_router(build_sync_router(settings, require_api_version))
    api.include_router(build_shares_router(settings, require_api_version))
    api.include_router(build_file_router(settings, require_api_version))
    api.include_router(build_roots_router(settings, require_api_version))
    api.include_router(build_account_sync_router(settings, require_api_version))
    api.include_router(build_feed_ws_router())
    api.include_router(build_feed_mux_router())
    api.include_router(build_auth_router(settings))
    api.include_router(build_account_router())
    api.include_router(build_admin_router(settings))
    api.mount("/static", StaticFiles(directory=WEB_ROOT / "static"), name="static")

    default_openapi = api.openapi

    def openapi() -> dict[str, Any]:
        document = default_openapi()
        register_v2_openapi_schemas(document)
        register_sync_openapi_schemas(document)
        register_shares_openapi_schemas(document)
        register_file_openapi_schemas(document)
        register_root_openapi_schemas(document)
        register_account_openapi_schemas(document)
        return document

    api.openapi = openapi  # type: ignore[method-assign]
    return api


def _validation_response(request: Request, errors: Any) -> Response:
    # Locations and messages only: input values are never echoed back.
    details = [
        {"loc": [p for p in err.get("loc", ()) if isinstance(p, str | int)], "msg": str(err.get("msg", ""))[:200]}
        for err in list(errors)[:20]
    ]
    return _json_error(request, 422, ErrorCode.VALIDATION_FAILED, "Request body failed validation", details=details)


def create_app(
    settings: Settings,
    store: TokenStore | None = None,
    *,
    clock: Clock | None = None,
    mailer: Mailer | None = None,
    oidc_http: httpx2.Client | None = None,
    sync_client: SyncClient | None = None,
    local: LocalKickTarget | None = None,
):
    """Return the ASGI application (FastAPI wrapped in the outer middleware)."""
    app_clock = clock if clock is not None else SystemClock()
    database = Database(settings.data_dir / "akashic.db")
    secret_key = load_secret_key(settings.secret_key_file)
    store = store if store is not None else TokenStore(settings.tokens_file)
    rate_limiter = RateLimiter(app_clock)
    audit_log = AuditLog(database, app_clock)
    feed_sockets = FeedSockets()
    local_target: LocalKickTarget = (
        feed_sockets
        if local is None
        else _LocalKickTargets(feed_sockets, local)
    )
    notifier: FeedNotifier | None = None
    account_feed: AccountFeed | None = None
    blob_store: LocalBlobStore | None = None
    documents: DocumentService | None = None
    files: FileService | None = None
    tree_service: TreeService | None = None
    root_service: RootService | None = None
    placement_service: PlacementService | None = None
    share_service: ShareService | None = None
    pass_issuer: PassIssuer | None = None
    pass_service: PassService | None = None
    app_sync_client: SyncClient | None = None
    internal_app: FastAPI | None = None
    sync_observations = {} if settings.allow_insecure_test_features else None
    if settings.sync_enabled:
        assert settings.internal_secret_file is not None
        assert settings.pass_signing_key_file is not None
        assert settings.sync_socket is not None
        internal_secret = load_secret_key(settings.internal_secret_file)
        pass_issuer = PassIssuer(
            load_pass_keys(
                settings.pass_signing_key_file,
                settings.pass_previous_key_file,
            ),
            app_clock,
        )
        notifier = FeedNotifier()
        account_feed = AccountFeed(database, app_clock)
        account_events = AccountFeedCoordinator(account_feed, notifier)
        blob_store = LocalBlobStore(settings.data_dir / "blobs")
        documents = DocumentService(
            database,
            blob_store,
            app_clock,
            notifier,
        )
        files = FileService(
            database,
            blob_store,
            StagingStore(settings.staging_dir),
            app_clock,
            notifier,
            audit_log,
            settings,
        )
        tree_service = TreeService(
            database,
            audit_log,
            app_clock,
            notifier,
        )
        root_service = RootService(database, app_clock, account_events, notifier)
        placement_service = PlacementService(
            database,
            app_clock,
            account_events,
        )
        pass_service = PassService(database, pass_issuer)
        app_sync_client = (
            sync_client
            if sync_client is not None
            else UnixSyncClient(settings.sync_socket, internal_secret)
        )
        share_service = ShareService(
            database,
            audit_log,
            app_clock,
            account_events,
            sync_client=app_sync_client,
        )
        from .internal_api import build_internal_app

        internal_app = build_internal_app(
            documents,
            pass_issuer,
            pass_service,
            internal_secret,
            database,
            sync_observations,
        )
    background_mailer: BackgroundMailer | None
    if mailer is None:
        background_mailer = BackgroundMailer(build_mailer(settings))
        app_mailer: Mailer = background_mailer
    elif isinstance(mailer, BackgroundMailer):
        background_mailer = mailer
        app_mailer = mailer
    else:
        background_mailer = None
        app_mailer = mailer

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        tasks: list[asyncio.Task[None]] = []
        if background_mailer is not None:
            background_mailer.start()
        if notifier is not None:
            notifier.bind(asyncio.get_running_loop())
        if (
            settings.sync_enabled
            and blob_store is not None
            and app_sync_client is not None
        ):
            tasks = [
                asyncio.create_task(
                    _periodic_thread_call(
                        60,
                        "maintenance",
                        run_maintenance,
                        database,
                        blob_store,
                        app_clock,
                        files,
                        share_service,
                    )
                ),
                asyncio.create_task(
                    _periodic_thread_call(
                        2,
                        "kick drain",
                        drain_kicks,
                        database,
                        app_sync_client,
                        app_clock,
                        local_target,
                    )
                ),
            ]
        try:
            yield
        finally:
            for task in tasks:
                task.cancel()
            if tasks:
                await asyncio.gather(*tasks, return_exceptions=True)
            if background_mailer is not None:
                await run_in_threadpool(background_mailer.stop)

    account_service = AccountService(database, audit_log, app_clock, settings)
    session_service = SessionService(database, audit_log, app_clock)
    email_codes = EmailCodes(database, app_mailer, rate_limiter, app_clock, secret_key)
    providers = load_providers(settings.oidc_providers_file) if settings.oidc_providers_file is not None else []
    app_oidc_http = oidc_http if oidc_http is not None else httpx2.Client()
    oidc_registry = OidcRegistry(providers, app_oidc_http, app_clock)
    api = build_fastapi(
        settings,
        store,
        account_service=account_service,
        session_service=session_service,
        rate_limiter=rate_limiter,
        clock=app_clock,
        lifespan=lifespan,
    )
    api.state.database = database
    api.state.secret_key = secret_key
    api.state.audit_log = audit_log
    api.state.email_codes = email_codes
    api.state.oidc_registry = oidc_registry
    api.state.documents = documents
    api.state.files = files
    api.state.tree_service = tree_service
    api.state.root_service = root_service
    api.state.placement_service = placement_service
    api.state.account_feed = account_feed
    api.state.share_service = share_service
    api.state.pass_service = pass_service
    api.state.sync_client = app_sync_client
    api.state.feed_notifier = notifier
    api.state.feed_sockets = feed_sockets
    body_limit_overrides = [
        (re.compile(r"/v2/vaults/[^/]+/ops"), 64 * 1024),
        (re.compile(r"/v2/passes"), 64 * 1024),
        (re.compile(r"/v2/uploads/[^/]+/pieces/[0-9]+"), 4_259_840),
        (re.compile(r"/v2/files/[^/]+/versions/[^/]+/thumbnail"), 49_152),
        (re.compile(r"/v2/files/[^/]+/thumbnails/[^/]+"), 49_152),
    ]
    timeout_overrides = [
        (
            re.compile(r"/v2/uploads/[^/]+/pieces/[0-9]+"),
            settings.file_request_timeout_s,
        ),
        (
            re.compile(r"/v2/uploads/[^/]+/commit"),
            settings.file_request_timeout_s,
        ),
        (
            re.compile(r"/v2/files/[^/]+/content"),
            settings.file_request_timeout_s,
        ),
    ]
    guarded_app: Any = (
        KickDrainMiddleware(
            BodyLimitMiddleware(
                api,
                settings.max_body_bytes,
                body_limit_overrides,
            ),
            database,
            app_sync_client,
            app_clock,
            local_target,
        )
        if app_sync_client is not None
        else BodyLimitMiddleware(
            api,
            settings.max_body_bytes,
            body_limit_overrides,
        )
    )
    if sync_observations is not None:
        guarded_app = SyncObservationMiddleware(guarded_app, sync_observations)
    app = RequestContextMiddleware(
        TimeoutMiddleware(
            AdminConcealmentMiddleware(
                guarded_app,
                session_service,
                account_service,
            ),
            settings.request_timeout_s,
            timeout_overrides,
        )
    )
    app.fastapi = api  # type: ignore[attr-defined]  # exposed for OpenAPI export and tests
    app.token_store = store  # type: ignore[attr-defined]
    app.clock = app_clock  # type: ignore[attr-defined]
    app.database = database  # type: ignore[attr-defined]
    app.mailer = app_mailer  # type: ignore[attr-defined]
    app.rate_limiter = rate_limiter  # type: ignore[attr-defined]
    app.audit_log = audit_log  # type: ignore[attr-defined]
    app.account_service = account_service  # type: ignore[attr-defined]
    app.session_service = session_service  # type: ignore[attr-defined]
    app.email_codes = email_codes  # type: ignore[attr-defined]
    app.oidc_registry = oidc_registry  # type: ignore[attr-defined]
    app.oidc_http = app_oidc_http  # type: ignore[attr-defined]
    app.documents = documents  # type: ignore[attr-defined]
    app.files = files  # type: ignore[attr-defined]
    app.tree_service = tree_service  # type: ignore[attr-defined]
    app.root_service = root_service  # type: ignore[attr-defined]
    app.placement_service = placement_service  # type: ignore[attr-defined]
    app.account_feed = account_feed  # type: ignore[attr-defined]
    app.share_service = share_service  # type: ignore[attr-defined]
    app.pass_service = pass_service  # type: ignore[attr-defined]
    app.sync_client = app_sync_client  # type: ignore[attr-defined]
    app.feed_notifier = notifier  # type: ignore[attr-defined]
    app.feed_sockets = feed_sockets  # type: ignore[attr-defined]
    app.internal_app = internal_app  # type: ignore[attr-defined]
    return app


async def _periodic_thread_call(
    interval_s: float,
    label: str,
    function: Any,
    *args: Any,
) -> None:
    while True:
        await asyncio.sleep(interval_s)
        try:
            await run_in_threadpool(function, *args)
        except Exception as exc:
            _log.error("%s failed (%s)", label, type(exc).__name__)
