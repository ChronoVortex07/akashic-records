"""Named route guards used by both authorization and route inventory tests."""

from __future__ import annotations

import hmac
from dataclasses import dataclass

from fastapi import Request, WebSocket, WebSocketException
from starlette.concurrency import run_in_threadpool
from starlette.exceptions import HTTPException as StarletteHTTPException

from .accounts.models import Role, User, UserStatus
from .accounts.sessions import DeviceSession, SessionError, WebSession
from .errors import ApiError, ErrorCode
from .sync.policy import NotVisible, Permission, require
from .sync.roots import require_root_revision

WEB_SESSION_COOKIE = "__Host-kapi_session"
FEED_SUBPROTOCOL = "akashic.feed.v1"
FEED_MUX_SUBPROTOCOL = "akashic.feed.v2"
_FEED_BEARER_PREFIX = "akashic.bearer."
_CLIENT_REVISION_PREFIX = "akashic.client-revision."
_MAX_CLIENT_REVISION_DIGITS = 6
CLIENT_REVISION_HEADER = "X-Akashic-Client-Revision"
LEGACY_CLIENT_REVISION = 5


class WebSessionRequired(Exception):
    """Signal that a browser route must start a new web sign-in."""


@dataclass(frozen=True)
class WebSessionContext:
    session: WebSession
    user: User


def public() -> None:
    """Declare that a route intentionally requires no authentication."""


def _internal_authorized(request: Request) -> bool:
    values = [
        value
        for name, value in request.scope.get("headers", [])
        if name.lower() == b"authorization"
    ]
    if len(values) != 1:
        return False
    secret = request.app.state.internal_secret
    expected = b"Bearer " + secret.hex().encode("ascii")
    return hmac.compare_digest(values[0], expected)


def internal_service(request: Request) -> None:
    """Conceal internal routes unless the complete shared secret matches."""

    if not _internal_authorized(request):
        raise StarletteHTTPException(status_code=404)


def _bearer(request: Request) -> str:
    header = request.headers.get("authorization")
    if not header:
        raise ApiError(
            401,
            ErrorCode.AUTH_MISSING,
            "Bearer token required",
            headers={"WWW-Authenticate": "Bearer"},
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
    return credential


def _authenticate_device_session(
    connection: Request | WebSocket,
    token: str,
) -> DeviceSession:
    """Validate one device token and publish its safe request/socket context."""

    authentication = (
        connection.app.state.session_service.authenticate_access_token_with_expiry(
            token
        )
    )
    session = authentication.session
    user = connection.app.state.account_service.get_user(session.user_id)
    if user is None or user.status is not UserStatus.ACTIVE:
        raise SessionError("session_revoked")
    connection.state.session_id = session.id
    connection.state.device_session = session
    connection.state.user = user
    connection.state.access_token_expires_at = authentication.expires_at
    return session


def device_session(request: Request) -> DeviceSession:
    """Require an active device access token and publish its safe session id."""

    try:
        session = _authenticate_device_session(request, _bearer(request))
    except SessionError as exc:
        if exc.code == "session_revoked":
            raise ApiError(
                401,
                ErrorCode.SESSION_REVOKED,
                "Device session has been revoked",
                headers={"WWW-Authenticate": 'Bearer error="invalid_token"'},
            ) from None
        raise ApiError(
            401,
            ErrorCode.AUTH_INVALID,
            "Token is invalid or has expired",
            headers={"WWW-Authenticate": 'Bearer error="invalid_token"'},
        ) from None
    request.state.client_revision = client_revision(request)
    return session


def client_revision(request: Request) -> int:
    """Return the declared client revision, treating a missing header as revision 5."""

    value = request.headers.get(CLIENT_REVISION_HEADER)
    if value is None:
        return LEGACY_CLIENT_REVISION
    try:
        revision = int(value.strip())
    except ValueError:
        revision = -1
    if revision < 0:
        raise ApiError(
            400,
            ErrorCode.VALIDATION_FAILED,
            f"{CLIENT_REVISION_HEADER} must be a non-negative integer",
        )
    return revision


def _websocket_bearer(websocket: WebSocket) -> str:
    offered = websocket.scope.get("subprotocols", ())
    candidates = [
        protocol[len(_FEED_BEARER_PREFIX) :]
        for protocol in offered
        if protocol.startswith(_FEED_BEARER_PREFIX)
    ]
    if len(candidates) != 1 or not candidates[0]:
        raise SessionError("invalid_grant")
    return candidates[0]


def _websocket_client_revision(websocket: WebSocket) -> int:
    offered = websocket.scope.get("subprotocols", ())
    candidates = [
        protocol[len(_CLIENT_REVISION_PREFIX) :]
        for protocol in offered
        if protocol.startswith(_CLIENT_REVISION_PREFIX)
    ]
    if not candidates:
        return LEGACY_CLIENT_REVISION
    if (
        len(candidates) != 1
        or not candidates[0].isdigit()
        or len(candidates[0]) > _MAX_CLIENT_REVISION_DIGITS
    ):
        raise SessionError("invalid_grant")
    try:
        return int(candidates[0])
    except ValueError:
        raise SessionError("invalid_grant") from None


def _require_feed_vault(
    websocket: WebSocket,
    user_id: str,
    vault_id: str,
    client_revision: int,
) -> None:
    with websocket.app.state.database.connect() as connection:
        require(connection, user_id, vault_id, Permission.READ)
        require_root_revision(connection, vault_id, client_revision)


async def device_session_ws(
    websocket: WebSocket,
    vault_id: str,
) -> DeviceSession:
    """Authenticate and authorize a feed socket without exposing bearer material."""

    try:
        offered = websocket.scope.get("subprotocols", ())
        if FEED_SUBPROTOCOL not in offered:
            raise SessionError("invalid_grant")
        if getattr(websocket.app.state, "tree_service", None) is None:
            raise NotVisible
        token = _websocket_bearer(websocket)
        revision = _websocket_client_revision(websocket)
        session = await run_in_threadpool(
            _authenticate_device_session,
            websocket,
            token,
        )
        await run_in_threadpool(
            _require_feed_vault,
            websocket,
            session.user_id,
            vault_id,
            revision,
        )
        websocket.state.feed_access_token = token
        websocket.state.client_revision = revision
        return session
    except (ApiError, NotVisible, SessionError):
        # Rejecting before accept becomes HTTP 403/WS 1006 in ASGI servers. Accept
        # only the public protocol, never the bearer protocol, then conceal as 4401.
        selected = (
            FEED_SUBPROTOCOL
            if FEED_SUBPROTOCOL in websocket.scope.get("subprotocols", ())
            else None
        )
        await websocket.accept(subprotocol=selected)
        raise WebSocketException(code=4401) from None


async def device_session_mux_ws(websocket: WebSocket) -> DeviceSession:
    """Authenticate one multiplexed feed socket without authorizing a root."""

    try:
        offered = websocket.scope.get("subprotocols", ())
        if FEED_MUX_SUBPROTOCOL not in offered:
            raise SessionError("invalid_grant")
        if getattr(websocket.app.state, "tree_service", None) is None:
            raise SessionError("invalid_grant")
        token = _websocket_bearer(websocket)
        revision = _websocket_client_revision(websocket)
        session = await run_in_threadpool(
            _authenticate_device_session,
            websocket,
            token,
        )
        websocket.state.feed_access_token = token
        websocket.state.client_revision = revision
        return session
    except SessionError:
        selected = (
            FEED_MUX_SUBPROTOCOL
            if FEED_MUX_SUBPROTOCOL in websocket.scope.get("subprotocols", ())
            else None
        )
        await websocket.accept(subprotocol=selected)
        raise WebSocketException(code=4401) from None


def _web_context(request: Request) -> WebSessionContext | None:
    cookie = request.cookies.get(WEB_SESSION_COOKIE)
    if cookie is None:
        return None
    session = request.app.state.session_service.get_web_session(cookie)
    if session is None:
        return None
    user = request.app.state.account_service.get_user(session.user_id)
    if user is None or user.status is not UserStatus.ACTIVE:
        return None
    context = WebSessionContext(session=session, user=user)
    request.state.web_session = context
    return context


def web_session(request: Request) -> WebSessionContext:
    context = _web_context(request)
    if context is None:
        raise WebSessionRequired
    return context


def web_admin(request: Request) -> WebSessionContext:
    context = _web_context(request)
    if context is None or context.user.role not in (Role.ADMIN, Role.OWNER):
        raise StarletteHTTPException(status_code=404)
    return context


def web_owner(request: Request) -> WebSessionContext:
    context = _web_context(request)
    if context is None or context.user.role is not Role.OWNER:
        raise StarletteHTTPException(status_code=404)
    return context


GUARDS = (
    public,
    device_session,
    device_session_ws,
    device_session_mux_ws,
    web_session,
    web_admin,
    web_owner,
)
INTERNAL_GUARDS = (internal_service,)
