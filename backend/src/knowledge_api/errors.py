"""Structured errors: every non-2xx response is ``{"error": {code, message, request_id}}``."""

from __future__ import annotations

import json
from enum import StrEnum
from typing import Any


class ErrorCode(StrEnum):
    AUTH_MISSING = "auth_missing"
    AUTH_INVALID = "auth_invalid"
    AUTH_UNAVAILABLE = "auth_unavailable"
    INVALID_GRANT = "invalid_grant"
    SESSION_REVOKED = "session_revoked"
    RATE_LIMITED = "rate_limited"
    SYNC_DISABLED = "sync_disabled"
    SYNC_UNAVAILABLE = "sync_unavailable"
    TOO_MANY_IDS = "too_many_ids"
    UNSUPPORTED_API_VERSION = "unsupported_api_version"
    VALIDATION_FAILED = "validation_failed"
    UNSUPPORTED_MEDIA_TYPE = "unsupported_media_type"
    PAYLOAD_TOO_LARGE = "payload_too_large"
    BAD_REQUEST = "bad_request"
    NOT_FOUND = "not_found"
    METHOD_NOT_ALLOWED = "method_not_allowed"
    REQUEST_TIMEOUT = "request_timeout"
    QUOTA_EXCEEDED = "quota_exceeded"
    FILE_TOO_LARGE = "file_too_large"
    PIECE_MISMATCH = "piece_mismatch"
    UPLOAD_MISMATCH = "upload_mismatch"
    TOO_MANY_UPLOADS = "too_many_uploads"
    UPDATE_REQUIRED = "update_required"
    ROLE_INHERITED = "role_inherited"
    SPLIT_BUSY = "split_busy"
    TOO_DEEP = "too_deep"
    CONFLICT = "conflict"
    MOVED = "moved"
    RANGE_NOT_SATISFIABLE = "range_not_satisfiable"
    INTERNAL_ERROR = "internal_error"


class ApiError(Exception):
    def __init__(
        self,
        status: int,
        code: ErrorCode,
        message: str,
        *,
        headers: dict[str, str] | None = None,
        extra: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message
        self.headers = headers or {}
        self.extra = extra or {}


def error_body(code: ErrorCode, message: str, request_id: str, **extra: Any) -> bytes:
    payload: dict[str, Any] = {"code": str(code), "message": message, "request_id": request_id}
    payload.update({k: v for k, v in extra.items() if v is not None})
    return json.dumps({"error": payload}, separators=(",", ":")).encode("utf-8")


async def send_error(send: Any, status: int, code: ErrorCode, message: str, request_id: str) -> None:
    """Emit an error response from raw ASGI middleware (outside FastAPI's handlers)."""
    body = error_body(code, message, request_id)
    await send(
        {
            "type": "http.response.start",
            "status": status,
            "headers": [
                (b"content-type", b"application/json"),
                (b"content-length", str(len(body)).encode()),
            ],
        }
    )
    await send({"type": "http.response.body", "body": body})
