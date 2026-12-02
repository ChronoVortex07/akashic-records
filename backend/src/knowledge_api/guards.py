"""Named route guards used by both authorization and route inventory tests."""

from __future__ import annotations

import hmac
from dataclasses import dataclass

from fastapi import Request
from starlette.exceptions import HTTPException as StarletteHTTPException

from .accounts.models import Role, User, UserStatus
from .accounts.sessions import DeviceSession, SessionError, WebSession
from .errors import ApiError, ErrorCode

WEB_SESSION_COOKIE = "__Host-kapi_session"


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


def device_session(request: Request) -> DeviceSession:
    """Require an active device access token and publish its safe session id."""

    try:
        session = request.app.state.session_service.authenticate_access_token(_bearer(request))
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

    user = request.app.state.account_service.get_user(session.user_id)
    if user is None or user.status is not UserStatus.ACTIVE:
        raise ApiError(
            401,
            ErrorCode.SESSION_REVOKED,
            "Device session has been revoked",
            headers={"WWW-Authenticate": 'Bearer error="invalid_token"'},
        )
    request.state.session_id = session.id
    request.state.device_session = session
    request.state.user = user
    return session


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


GUARDS = (public, device_session, web_session, web_admin, web_owner)
INTERNAL_GUARDS = (internal_service,)
