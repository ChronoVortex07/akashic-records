"""Pure-ASGI middleware, applied OUTSIDE the FastAPI app so that every response —
including 500s, 413s and timeouts — gets a request id, safe headers and one log line.

Order (outermost first): RequestContext -> Timeout -> AdminConcealment ->
BodyLimit -> FastAPI.
"""

from __future__ import annotations

import logging
import re
import time
import uuid
from typing import Any

import anyio
from starlette.datastructures import MutableHeaders
from starlette.exceptions import HTTPException
from starlette.requests import Request

from .accounts.models import Role, UserStatus
from .errors import ErrorCode, send_error
from .guards import WEB_SESSION_COOKIE
from .web.security import error_page, is_html_path

ASGIApp = Any
_access = logging.getLogger("knowledge_api.access")
_errors = logging.getLogger("knowledge_api.error")


def request_id_of(scope: dict[str, Any]) -> str:
    return scope.get("state", {}).get("request_id", "req_unknown")


async def _request_error(
    scope: dict[str, Any], send: Any, status: int, code: ErrorCode, message: str, request_id: str,
) -> None:
    if is_html_path(scope.get("path", "")):
        await error_page(status)(scope, None, send)
    else:
        await send_error(send, status, code, message, request_id)


class AdminConcealmentMiddleware:
    """Conceal the complete admin namespace before route matching."""

    def __init__(self, app: ASGIApp, session_service: Any, account_service: Any) -> None:
        self.app = app
        self.session_service = session_service
        self.account_service = account_service

    async def __call__(self, scope: dict[str, Any], receive: Any, send: Any) -> None:
        path = scope.get("path", "")
        if scope["type"] != "http" or not (
            path == "/admin" or path.startswith("/admin/")
        ):
            await self.app(scope, receive, send)
            return

        cookie = Request(scope).cookies.get(WEB_SESSION_COOKIE)
        allowed = await anyio.to_thread.run_sync(self._is_active_admin, cookie)
        if not allowed:
            await error_page(404)(scope, receive, send)
            return
        await self.app(scope, receive, send)

    def _is_active_admin(self, cookie: str | None) -> bool:
        if cookie is None:
            return False
        session = self.session_service.get_web_session(cookie)
        if session is None:
            return False
        user = self.account_service.get_user(session.user_id)
        return user is not None and user.status is UserStatus.ACTIVE and user.role in (
            Role.ADMIN,
            Role.OWNER,
        )


class RequestContextMiddleware:
    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: dict[str, Any], receive: Any, send: Any) -> None:
        if scope["type"] not in {"http", "websocket"}:
            await self.app(scope, receive, send)
            return
        is_websocket = scope["type"] == "websocket"
        request_id = "req_" + uuid.uuid4().hex
        state = scope.setdefault("state", {})
        state["request_id"] = request_id
        started = time.perf_counter()
        status = {"code": 500, "sent": False}

        async def send_wrapper(message: dict[str, Any]) -> None:
            if message["type"] == "http.response.start":
                status["code"], status["sent"] = message["status"], True
                headers = MutableHeaders(scope=message)
                headers["X-Request-ID"] = request_id
                headers["Cache-Control"] = "no-store"
                headers["X-Content-Type-Options"] = "nosniff"
                headers["Referrer-Policy"] = "no-referrer"
            elif message["type"] == "websocket.accept":
                status["code"], status["sent"] = 101, True
            elif message["type"] == "websocket.close" and not status["sent"]:
                status["code"], status["sent"] = message.get("code", 1000), True
            await send(message)

        try:
            await self.app(scope, receive, send_wrapper)
        except Exception:
            # Starlette's ServerErrorMiddleware already sent our 500 envelope and re-raised.
            _errors.exception("unhandled exception", extra={"request_id": request_id})
            if not status["sent"] and is_websocket:
                await send_wrapper({"type": "websocket.close", "code": 1011})
            elif not status["sent"]:
                await _request_error(scope, send_wrapper, 500, ErrorCode.INTERNAL_ERROR, "Internal server error", request_id)
        finally:
            # Path only: no query string, no headers, no body. Truncated against log spam.
            _access.info(
                "request",
                extra={
                    "request_id": request_id,
                    "method": "WS" if is_websocket else scope.get("method"),
                    "path": str(scope.get("path", ""))[:200],
                    "status": status["code"],
                    "duration_ms": round((time.perf_counter() - started) * 1000, 2),
                    "token_id": state.get("token_id"),
                    "session_id": state.get("session_id"),
                },
            )


class SyncObservationMiddleware:
    """Counts sync byte requests only when the insecure E2E feature gate is enabled."""

    _ROUTES = (
        ("POST", re.compile(r"/v2/vaults/[^/]+/uploads"), "upload_requests"),
        ("PUT", re.compile(r"/v2/uploads/[^/]+/pieces/[0-9]+"), "piece_requests"),
        ("POST", re.compile(r"/v2/uploads/[^/]+/commit"), "commit_requests"),
        ("GET", re.compile(r"/v2/files/[^/]+/content"), "download_range_requests"),
    )

    def __init__(self, app: ASGIApp, counts: dict[str, int]) -> None:
        self.app = app
        self.counts = counts

    async def __call__(self, scope: dict[str, Any], receive: Any, send: Any) -> None:
        if scope["type"] == "http":
            method = str(scope.get("method", ""))
            path = str(scope.get("path", ""))
            for expected_method, pattern, key in self._ROUTES:
                if method == expected_method and pattern.fullmatch(path) is not None:
                    self.counts[key] = self.counts.get(key, 0) + 1
                    break
        await self.app(scope, receive, send)


class TimeoutMiddleware:
    """Bound total request handling time (including slow request bodies)."""

    def __init__(
        self,
        app: ASGIApp,
        timeout_s: float,
        overrides: list[tuple[re.Pattern[str], float]] | None = None,
    ) -> None:
        self.app = app
        self.timeout_s = timeout_s
        self.overrides = list(overrides or [])

    async def __call__(self, scope: dict[str, Any], receive: Any, send: Any) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        timeout_s = self._timeout_for(str(scope.get("path", "")))
        deadline = time.monotonic() + timeout_s
        scope.setdefault("state", {})["request_deadline"] = deadline
        started = False

        async def send_wrapper(message: dict[str, Any]) -> None:
            nonlocal started
            if message["type"] == "http.response.start":
                if time.monotonic() >= deadline:
                    raise TimeoutError
                started = True
            await send(message)

        try:
            with anyio.fail_after(timeout_s):
                await self.app(scope, receive, send_wrapper)
        except TimeoutError:
            if started:
                raise
            await _request_error(scope, send, 503, ErrorCode.REQUEST_TIMEOUT, "Request processing timed out", request_id_of(scope))

    def _timeout_for(self, path: str) -> float:
        for pattern, timeout_s in self.overrides:
            if pattern.fullmatch(path) is not None:
                return timeout_s
        return self.timeout_s


class BodyTooLarge(HTTPException):
    def __init__(self) -> None:
        super().__init__(status_code=413)


class BodyLimitMiddleware:
    """Reject bodies over the limit, by Content-Length up front and by counting streamed bytes."""

    def __init__(
        self,
        app: ASGIApp,
        default_limit: int,
        overrides: list[tuple[re.Pattern[str], int]] | None = None,
    ) -> None:
        self.app = app
        self.default_limit = default_limit
        self.overrides = list(overrides or [])

    async def __call__(self, scope: dict[str, Any], receive: Any, send: Any) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        rid = request_id_of(scope)
        limit = self._limit_for(str(scope.get("path", "")))
        for name, value in scope.get("headers", []):
            if name == b"content-length":
                try:
                    declared = int(value)
                except ValueError:
                    await _request_error(scope, send, 400, ErrorCode.BAD_REQUEST, "Invalid Content-Length header", rid)
                    return
                if declared > limit:
                    await _request_error(scope, send, 413, ErrorCode.PAYLOAD_TOO_LARGE, self._message(limit), rid)
                    return
        received = 0
        started = False

        async def limited_receive() -> dict[str, Any]:
            nonlocal received
            message = await receive()
            if message["type"] == "http.request":
                received += len(message.get("body", b""))
                if received > limit:
                    # An HTTPException subclass, so FastAPI's body parser re-raises it unchanged
                    # and the app's handler renders the 413 envelope.
                    raise BodyTooLarge()
            return message

        async def send_wrapper(message: dict[str, Any]) -> None:
            nonlocal started
            if message["type"] == "http.response.start":
                started = True
            await send(message)

        try:
            await self.app(scope, limited_receive, send_wrapper)
        except BodyTooLarge:
            if started:
                raise
            await _request_error(scope, send, 413, ErrorCode.PAYLOAD_TOO_LARGE, self._message(limit), rid)

    def _limit_for(self, path: str) -> int:
        for pattern, limit in self.overrides:
            if pattern.fullmatch(path) is not None:
                return limit
        return self.default_limit

    @staticmethod
    def _message(limit: int) -> str:
        return f"Request body exceeds {limit} bytes"
