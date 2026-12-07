"""Public account-authenticated routes for attachment transfer and history."""

from __future__ import annotations

import logging
import re
from collections.abc import Callable
from dataclasses import asdict
from typing import Annotated, Any

from fastapi import APIRouter, Depends, Header, Request, Response
from pydantic import BeforeValidator, TypeAdapter
from starlette.concurrency import run_in_threadpool
from starlette.requests import ClientDisconnect

from .api_v2 import _ERROR_RESPONSES, _json_body
from .config import PIECE_BYTES, Settings
from .errors import ApiError, ErrorCode
from .guards import device_session
from .schemas import (
    CommitResponse,
    CommitUploadRequest,
    ErrorEnvelope,
    FileVersionInfo,
    FileVersionsResponse,
    NodeView,
    PieceResponse,
    RestoreFileRequest,
    RestoreFileResponse,
    StartUploadRequest,
    StartUploadResponse,
    StorageInfo,
)
from .sync import quota
from .sync.files import (
    CommitResult,
    FileTooLarge,
    InvalidThumbnail,
    PieceMismatch,
    RangeNotSatisfiable,
    TooManyUploads,
    UploadCancelled,
    UploadMismatch,
)
from .sync.policy import NotVisible, Permission, require, require_node
from .sync.roots import require_root_revision

_START_UPLOAD = TypeAdapter(StartUploadRequest)
_COMMIT_UPLOAD = TypeAdapter(CommitUploadRequest)
_RESTORE_FILE = TypeAdapter(RestoreFileRequest)
_REQUEST_MODELS = (StartUploadRequest, CommitUploadRequest, RestoreFileRequest)
_RANGE = re.compile(r"bytes=([0-9]+)-([0-9]+)")
_PIECE_INDEX = re.compile(r"[0-9]+")
_log = logging.getLogger("knowledge_api.files")

_DOWNLOAD_HEADERS = {
    "Content-Type": "application/octet-stream",
    "Content-Disposition": "attachment",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
}

_FILE_ERROR_RESPONSES = {
    **_ERROR_RESPONSES,
    409: {"model": ErrorEnvelope, "description": "Upload or storage conflict"},
    416: {"model": ErrorEnvelope, "description": "Requested file range is not satisfiable"},
}


def register_file_openapi_schemas(document: dict[str, Any]) -> None:
    """Register request models parsed manually after authentication."""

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


def _piece_request_body() -> dict[str, Any]:
    return {
        "requestBody": {
            "required": True,
            "content": {
                "application/octet-stream": {
                    "schema": {"type": "string", "format": "binary"}
                }
            },
        }
    }


def _thumbnail_request_body() -> dict[str, Any]:
    binary = {"schema": {"type": "string", "format": "binary"}}
    return {
        "requestBody": {
            "required": True,
            "content": {
                "image/jpeg": binary,
                "image/webp": binary,
            },
        }
    }


def _fields(model: type[Any]) -> frozenset[str]:
    return frozenset(model.model_fields)


def _parse_piece_index(value: Any) -> int:
    if not isinstance(value, str) or _PIECE_INDEX.fullmatch(value) is None:
        raise ValueError("Piece index must contain only unsigned decimal digits")
    return int(value)


PieceIndex = Annotated[int, BeforeValidator(_parse_piece_index)]


def _not_found() -> ApiError:
    return ApiError(404, ErrorCode.NOT_FOUND, "No such endpoint")


def _gate_root(request: Request, root_id: str) -> None:
    try:
        with request.app.state.database.connect() as connection:
            require(connection, request.state.user.id, root_id, Permission.READ)
            require_root_revision(
                connection, root_id, request.state.client_revision
            )
    except NotVisible:
        raise _not_found() from None


def _gate_node(request: Request, node_id: str) -> None:
    try:
        with request.app.state.database.connect() as connection:
            node = require_node(
                connection, request.state.user.id, node_id, Permission.READ
            )
            require_root_revision(
                connection, node["vault_id"], request.state.client_revision
            )
    except NotVisible:
        raise _not_found() from None


def _gate_upload(request: Request, upload_id: str) -> None:
    try:
        with request.app.state.database.connect() as connection:
            row = connection.execute(
                "SELECT vault_id FROM uploads WHERE id = ?", (upload_id,)
            ).fetchone()
            if row is None:
                return
            require(
                connection,
                request.state.user.id,
                row["vault_id"],
                Permission.READ,
            )
            require_root_revision(
                connection, row["vault_id"], request.state.client_revision
            )
    except NotVisible:
        raise _not_found() from None


def _gate_upload_intent(request: Request, intent_id: str) -> None:
    with request.app.state.database.connect() as connection:
        row = connection.execute(
            """SELECT vault_id FROM uploads
               WHERE device_session_id = ? AND intent_id = ?""",
            (request.state.device_session.id, intent_id),
        ).fetchone()
    if row is not None:
        _gate_root(request, row["vault_id"])


def _range_error(size: int) -> ApiError:
    return ApiError(
        416,
        ErrorCode.RANGE_NOT_SATISFIABLE,
        "Requested file range is not satisfiable",
        headers={"Content-Range": f"bytes */{size}"},
    )


def _mapped_error(request: Request, exception: Exception) -> ApiError:
    if isinstance(exception, NotVisible):
        return _not_found()
    if isinstance(exception, quota.QuotaExceeded):
        owner = (
            "you"
            if exception.owner_user_id == request.state.user.id
            else exception.owner_display_name
        )
        return ApiError(
            409,
            ErrorCode.QUOTA_EXCEEDED,
            "Storage quota exceeded",
            extra={
                "used_bytes": exception.used_bytes,
                "quota_bytes": exception.quota_bytes,
                "owner": owner,
            },
        )
    if isinstance(exception, FileTooLarge):
        return ApiError(
            413,
            ErrorCode.FILE_TOO_LARGE,
            "File exceeds the configured size limit",
            extra={"max_file_bytes": exception.max_file_bytes},
        )
    if isinstance(exception, PieceMismatch):
        return ApiError(
            422,
            ErrorCode.PIECE_MISMATCH,
            "Piece does not match the upload",
        )
    if isinstance(exception, UploadCancelled):
        return ApiError(409, ErrorCode.UPLOAD_MISMATCH, "Upload intent has been cancelled")
    if isinstance(exception, UploadMismatch):
        return ApiError(
            422,
            ErrorCode.UPLOAD_MISMATCH,
            "Uploaded content does not match its declaration",
        )
    if isinstance(exception, TooManyUploads):
        return ApiError(
            409,
            ErrorCode.TOO_MANY_UPLOADS,
            "Too many uploads are already open",
        )
    if isinstance(exception, RangeNotSatisfiable):
        return _range_error(exception.size)
    if isinstance(exception, InvalidThumbnail):
        return ApiError(
            422,
            ErrorCode.VALIDATION_FAILED,
            "Thumbnail bytes or Content-Type are invalid",
        )
    raise exception


async def _service_call(
    request: Request, function: Callable[..., Any], *args: Any
) -> Any:
    try:
        return await run_in_threadpool(function, *args)
    except (
        NotVisible,
        quota.QuotaExceeded,
        FileTooLarge,
        PieceMismatch,
        UploadMismatch,
        UploadCancelled,
        TooManyUploads,
        RangeNotSatisfiable,
        InvalidThumbnail,
    ) as exception:
        raise _mapped_error(request, exception) from None


def _node(value: Any) -> NodeView:
    return NodeView(**asdict(value))


def _commit(value: CommitResult) -> CommitResponse:
    return CommitResponse(
        node=_node(value.node),
        version_id=value.version_id,
        replaced=None if value.replaced is None else asdict(value.replaced),
    )


async def _probe_size(
    request: Request, node_id: str, version_id: str
) -> int:
    service = request.app.state.files
    try:
        _data, _start, size = await run_in_threadpool(
            service.read_range,
            request.state.user.id,
            node_id,
            version_id,
            0,
            0,
        )
        return size
    except RangeNotSatisfiable as exception:
        if exception.size == 0:
            return 0
        raise _range_error(exception.size) from None
    except NotVisible:
        raise _not_found() from None


async def _small_whole_file(
    request: Request, node_id: str, version_id: str
) -> tuple[bytes, int]:
    service = request.app.state.files
    try:
        data, _start, size = await run_in_threadpool(
            service.read_range,
            request.state.user.id,
            node_id,
            version_id,
            0,
            PIECE_BYTES - 1,
        )
    except RangeNotSatisfiable as exception:
        if exception.size == 0:
            return b"", 0
        raise _range_error(exception.size) from None
    except NotVisible:
        raise _not_found() from None
    if size > PIECE_BYTES:
        raise _range_error(size)
    return data, size


def build_file_router(
    settings: Settings,
    require_api_version: Callable[[Request], None],
) -> APIRouter:
    router = APIRouter(prefix="/v2", responses=_FILE_ERROR_RESPONSES)

    def require_sync_enabled() -> None:
        if not settings.sync_enabled:
            raise ApiError(
                404,
                ErrorCode.SYNC_DISABLED,
                "Sync is not configured on this server",
            )

    def rate_limit(request: Request, kind: str, limit: int) -> None:
        session_id = request.state.device_session.id
        if not request.app.state.rate_limiter.allow(
            f"sync-{kind}:{session_id}", limit, 60
        ):
            raise ApiError(
                429,
                ErrorCode.RATE_LIMITED,
                "Too many file requests",
                headers={"Retry-After": "60"},
            )

    def storage_rate_limit(request: Request) -> None:
        rate_limit(request, "storage", 60)

    def upload_start_rate_limit(request: Request) -> None:
        rate_limit(request, "upload-start", 120)

    def piece_rate_limit(request: Request) -> None:
        rate_limit(request, "piece", 600)

    def commit_rate_limit(request: Request) -> None:
        rate_limit(request, "commit", 120)

    def content_rate_limit(request: Request) -> None:
        rate_limit(request, "content", 600)

    def restore_rate_limit(request: Request) -> None:
        rate_limit(request, "file-restore", 30)

    def thumbnail_put_rate_limit(request: Request) -> None:
        rate_limit(request, "thumbnail-put", 120)

    def thumbnail_get_rate_limit(request: Request) -> None:
        rate_limit(request, "thumbnail-get", 600)

    authenticated = [
        Depends(device_session),
        Depends(require_api_version),
        Depends(require_sync_enabled),
    ]

    @router.get(
        "/storage",
        response_model=StorageInfo,
        tags=["v2-files"],
        dependencies=[*authenticated, Depends(storage_rate_limit)],
    )
    async def storage(request: Request) -> StorageInfo:
        value = await _service_call(
            request, request.app.state.files.storage, request.state.user.id
        )
        return StorageInfo(**asdict(value))

    @router.post(
        "/vaults/{vault_id}/uploads",
        response_model=StartUploadResponse,
        tags=["v2-files"],
        dependencies=[*authenticated, Depends(upload_start_rate_limit)],
        openapi_extra=_request_body(StartUploadRequest),
    )
    async def start_upload(vault_id: str, request: Request) -> StartUploadResponse:
        body = await _json_body(
            request, _START_UPLOAD, _fields(StartUploadRequest)
        )
        _gate_root(request, vault_id)
        value = await _service_call(
            request,
            request.app.state.files.start_upload,
            request.state.user.id,
            request.state.device_session.id,
            vault_id,
            body.node_id,
            body.sha256,
            body.size,
            body.base_version_id,
            body.intent_id,
        )
        return StartUploadResponse(
            status=value.status,
            upload_id=value.upload_id,
            piece_bytes=PIECE_BYTES,
            missing=value.missing,
            result=None if value.result is None else _commit(value.result),
        )

    @router.delete(
        "/uploads/{upload_id}",
        status_code=204,
        tags=["v2-files"],
        dependencies=[*authenticated, Depends(commit_rate_limit)],
    )
    async def cancel_upload(upload_id: str, request: Request) -> Response:
        _gate_upload(request, upload_id)
        await _service_call(
            request, request.app.state.files.cancel_upload,
            request.state.user.id, request.state.device_session.id, upload_id,
        )
        return Response(status_code=204)

    @router.delete(
        "/upload-intents/{intent_id}",
        status_code=204,
        tags=["v2-files"],
        dependencies=[*authenticated, Depends(commit_rate_limit)],
    )
    async def cancel_upload_intent(intent_id: str, request: Request) -> Response:
        if re.fullmatch(r"[0-9a-f]{32}", intent_id) is None:
            raise ApiError(422, ErrorCode.VALIDATION_FAILED, "Invalid upload intent")
        _gate_upload_intent(request, intent_id)
        await _service_call(
            request, request.app.state.files.cancel_upload_intent,
            request.state.user.id, request.state.device_session.id, intent_id,
        )
        return Response(status_code=204)

    @router.put(
        "/uploads/{upload_id}/pieces/{index}",
        response_model=PieceResponse,
        tags=["v2-files"],
        dependencies=[*authenticated, Depends(piece_rate_limit)],
        openapi_extra=_piece_request_body(),
    )
    async def put_piece(
        upload_id: str,
        index: PieceIndex,
        request: Request,
        piece_sha256: Annotated[
            str,
            Header(
                alias="X-Piece-Sha256",
                pattern=r"^[0-9a-f]{64}$",
            ),
        ],
    ) -> PieceResponse:
        _gate_upload(request, upload_id)
        content_type = request.headers.get("content-type", "")
        if content_type.split(";", 1)[0].strip().lower() != "application/octet-stream":
            raise ApiError(
                415,
                ErrorCode.UNSUPPORTED_MEDIA_TYPE,
                "Content-Type must be application/octet-stream",
            )
        try:
            data = await request.body()
        except ClientDisconnect:
            _log.info(
                "piece upload client disconnected",
                extra={
                    "request_id": request.state.request_id,
                    "session_id": request.state.device_session.id,
                    "upload_id": upload_id,
                },
            )
            return Response(status_code=499)
        missing = await _service_call(
            request,
            request.app.state.files.put_piece,
            request.state.user.id,
            request.state.device_session.id,
            upload_id,
            index,
            data,
            piece_sha256,
        )
        return PieceResponse(missing=missing)

    @router.post(
        "/uploads/{upload_id}/commit",
        response_model=CommitResponse,
        tags=["v2-files"],
        dependencies=[*authenticated, Depends(commit_rate_limit)],
        openapi_extra=_request_body(CommitUploadRequest),
    )
    async def commit_upload(upload_id: str, request: Request) -> CommitResponse:
        await _json_body(
            request, _COMMIT_UPLOAD, _fields(CommitUploadRequest)
        )
        _gate_upload(request, upload_id)
        value = await _service_call(
            request,
            request.app.state.files.commit_upload,
            request.state.user.id,
            request.state.device_session.id,
            upload_id,
        )
        return _commit(value)

    @router.get(
        "/files/{node_id}/content",
        response_class=Response,
        responses={
            200: {
                "description": "Complete file no larger than one piece",
                "content": {
                    "application/octet-stream": {
                        "schema": {"type": "string", "format": "binary"}
                    }
                },
            },
            206: {
                "description": "Requested file range",
                "content": {
                    "application/octet-stream": {
                        "schema": {"type": "string", "format": "binary"}
                    }
                },
            },
        },
        tags=["v2-files"],
        dependencies=[*authenticated, Depends(content_rate_limit)],
    )
    async def file_content(
        node_id: str,
        version_id: str,
        request: Request,
        range_header: Annotated[str | None, Header(alias="Range")] = None,
    ) -> Response:
        _gate_node(request, node_id)
        if range_header is None:
            data, _size = await _small_whole_file(request, node_id, version_id)
            return Response(content=data, status_code=200, headers=_DOWNLOAD_HEADERS)

        match = _RANGE.fullmatch(range_header)
        start: int | None = None
        end: int | None = None
        if match is not None:
            try:
                start, end = (int(part) for part in match.groups())
            except ValueError:
                pass
        if (
            start is None
            or end is None
            or end < start
            or end - start + 1 > PIECE_BYTES
        ):
            raise _range_error(await _probe_size(request, node_id, version_id))

        value = await _service_call(
            request,
            request.app.state.files.read_range,
            request.state.user.id,
            node_id,
            version_id,
            start,
            end,
        )
        data, actual_start, size = value
        headers = {
            **_DOWNLOAD_HEADERS,
            "Content-Range": (
                f"bytes {actual_start}-{actual_start + len(data) - 1}/{size}"
            ),
        }
        return Response(content=data, status_code=206, headers=headers)

    @router.get(
        "/files/{node_id}/versions",
        response_model=FileVersionsResponse,
        tags=["v2-files"],
        dependencies=authenticated,
    )
    async def list_versions(node_id: str, request: Request) -> FileVersionsResponse:
        _gate_node(request, node_id)
        values = await _service_call(
            request,
            request.app.state.files.list_versions,
            request.state.user.id,
            node_id,
        )
        return FileVersionsResponse(
            versions=[FileVersionInfo(**asdict(value)) for value in values]
        )

    @router.put(
        "/files/{node_id}/thumbnails/{sha256}",
        response_class=Response,
        tags=["v2-files"],
        dependencies=[*authenticated, Depends(thumbnail_put_rate_limit)],
        openapi_extra=_thumbnail_request_body(),
    )
    async def put_content_thumbnail(
        node_id: str,
        sha256: str,
        request: Request,
    ) -> Response:
        _gate_node(request, node_id)
        content_type = request.headers.get("content-type", "")
        content_type = content_type.split(";", 1)[0].strip().lower()
        data = await request.body()
        await _service_call(
            request,
            request.app.state.files.put_content_thumbnail,
            request.state.user.id,
            request.state.device_session.id,
            node_id,
            sha256,
            data,
            content_type,
        )
        return Response(status_code=200)

    @router.get(
        "/files/{node_id}/thumbnails/{sha256}",
        response_class=Response,
        responses={
            200: {
                "description": "Opaque thumbnail bytes",
                "content": {
                    "application/octet-stream": {
                        "schema": {"type": "string", "format": "binary"}
                    }
                },
            }
        },
        tags=["v2-files"],
        dependencies=[*authenticated, Depends(thumbnail_get_rate_limit)],
    )
    async def get_content_thumbnail(
        node_id: str,
        sha256: str,
        request: Request,
    ) -> Response:
        _gate_node(request, node_id)
        data = await _service_call(
            request,
            request.app.state.files.get_content_thumbnail,
            request.state.user.id,
            node_id,
            sha256,
        )
        return Response(content=data, status_code=200, headers=_DOWNLOAD_HEADERS)

    @router.put(
        "/files/{node_id}/versions/{version_id}/thumbnail",
        response_class=Response,
        tags=["v2-files"],
        dependencies=[*authenticated, Depends(thumbnail_put_rate_limit)],
        openapi_extra=_thumbnail_request_body(),
    )
    async def put_thumbnail(
        node_id: str,
        version_id: str,
        request: Request,
    ) -> Response:
        _gate_node(request, node_id)
        content_type = request.headers.get("content-type", "")
        content_type = content_type.split(";", 1)[0].strip().lower()
        data = await request.body()
        await _service_call(
            request,
            request.app.state.files.put_thumbnail,
            request.state.user.id,
            request.state.device_session.id,
            node_id,
            version_id,
            data,
            content_type,
        )
        return Response(status_code=200)

    @router.get(
        "/files/{node_id}/versions/{version_id}/thumbnail",
        response_class=Response,
        responses={
            200: {
                "description": "Opaque thumbnail bytes",
                "content": {
                    "application/octet-stream": {
                        "schema": {"type": "string", "format": "binary"}
                    }
                },
            }
        },
        tags=["v2-files"],
        dependencies=[*authenticated, Depends(thumbnail_get_rate_limit)],
    )
    async def get_thumbnail(
        node_id: str,
        version_id: str,
        request: Request,
    ) -> Response:
        _gate_node(request, node_id)
        data = await _service_call(
            request,
            request.app.state.files.get_thumbnail,
            request.state.user.id,
            node_id,
            version_id,
        )
        return Response(content=data, status_code=200, headers=_DOWNLOAD_HEADERS)

    @router.post(
        "/files/{node_id}/versions/{version_id}/restore",
        response_model=RestoreFileResponse,
        tags=["v2-files"],
        dependencies=[*authenticated, Depends(restore_rate_limit)],
        openapi_extra=_request_body(RestoreFileRequest),
    )
    async def restore_version(
        node_id: str, version_id: str, request: Request
    ) -> RestoreFileResponse:
        await _json_body(request, _RESTORE_FILE, _fields(RestoreFileRequest))
        _gate_node(request, node_id)
        value = await _service_call(
            request,
            request.app.state.files.restore_version,
            request.state.user.id,
            request.state.device_session.id,
            node_id,
            version_id,
        )
        return RestoreFileResponse(node=_node(value))

    return router
