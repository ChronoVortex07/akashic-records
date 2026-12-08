"""Private knowledge API served only over the inter-service Unix socket."""

from __future__ import annotations

import base64
import binascii
import json
from typing import Any, Literal

from fastapi import Depends, FastAPI
from fastapi.exceptions import RequestValidationError
from fastapi.responses import Response
from pydantic import BaseModel, ConfigDict
from starlette.exceptions import HTTPException as StarletteHTTPException

from .db import Database
from .guards import _internal_authorized, internal_service
from .middleware import BodyLimitMiddleware
from .sync.documents import DocumentService, Editor, InvalidDocument
from .sync.passes import PassIssuer, PassService
from .sync.policy import NotVisible

_MAX_BODY_BYTES = 32 * 1024 * 1024


class _EditorBody(BaseModel):
    model_config = ConfigDict(extra="forbid")

    user_id: str
    session_id: str


class _StoreBody(BaseModel):
    model_config = ConfigDict(extra="forbid")

    state: str
    editors: list[_EditorBody]
    snapshot: Literal["before-restore"] | None = None
    restore: _EditorBody | None = None


class _ValidatePassBody(BaseModel):
    model_config = ConfigDict(extra="forbid")

    sid: str
    sub: str
    doc: str
    mode: Literal["read", "edit"]


class _InternalConcealmentMiddleware:
    """Run authentication before body parsing and body-size disclosure."""

    def __init__(self, app: Any) -> None:
        self.app = app

    async def __call__(self, scope: dict[str, Any], receive: Any, send: Any) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        request = _ScopeRequest(scope)
        if not _internal_authorized(request):
            await Response(status_code=404)(scope, receive, send)
            return
        await self.app(scope, receive, send)


class _ScopeRequest:
    """The small Request surface used by the shared internal guard helper."""

    def __init__(self, scope: dict[str, Any]) -> None:
        self.scope = scope
        self.app = scope["app"]


def build_internal_app(
    documents: DocumentService,
    issuer: PassIssuer,
    passes: PassService,
    secret: bytes,
    database: Database | None = None,
    sync_observations: dict[str, int] | None = None,
) -> FastAPI:
    app = FastAPI(
        title="knowledge-api-internal",
        docs_url=None,
        redoc_url=None,
        openapi_url=None,
    )
    app.state.internal_secret = secret
    app.state.documents = documents
    app.state.pass_issuer = issuer
    app.state.pass_service = passes

    @app.exception_handler(RequestValidationError)
    async def _validation_error(_request: Any, _exc: Exception) -> Response:
        return Response(status_code=422)

    @app.exception_handler(StarletteHTTPException)
    async def _http_error(_request: Any, exc: StarletteHTTPException) -> Response:
        return Response(status_code=exc.status_code)

    @app.get(
        "/internal/pass-keys",
        dependencies=[Depends(internal_service)],
    )
    def pass_keys() -> dict[str, list[dict[str, str]]]:
        return {"keys": issuer.public_jwks()}

    @app.post(
        "/internal/passes/validate",
        dependencies=[Depends(internal_service)],
    )
    def validate_pass(body: _ValidatePassBody) -> dict[str, str | None]:
        validated = passes.validate(body.sid, body.sub, body.doc, body.mode)
        if validated is None:
            raise StarletteHTTPException(status_code=403)
        mode, root_id = validated
        return {"mode": mode, "root_id": root_id,
                "awareness_name": passes.awareness_name(body.sub, root_id)}

    @app.post(
        "/internal/documents/{node_id}/load",
        dependencies=[Depends(internal_service)],
    )
    def load_document(node_id: str) -> Response:
        state = documents.load(node_id)
        if state is None:
            raise StarletteHTTPException(status_code=404)
        return Response(content=state, media_type="application/octet-stream")

    @app.post(
        "/internal/documents/{node_id}/store",
        dependencies=[Depends(internal_service)],
        status_code=204,
    )
    def store_document(node_id: str, body: _StoreBody) -> Response:
        try:
            state = base64.b64decode(body.state, validate=True)
        except (binascii.Error, ValueError):
            raise StarletteHTTPException(status_code=422) from None
        editors = [
            Editor(user_id=item.user_id, session_id=item.session_id)
            for item in body.editors
        ]
        try:
            stored = documents.store(
                node_id,
                state,
                editors,
                snapshot=body.snapshot,
                restore=None if body.restore is None else Editor(**body.restore.model_dump()),
            )
        except NotVisible:
            raise StarletteHTTPException(status_code=403) from None
        except InvalidDocument:
            raise StarletteHTTPException(status_code=422) from None
        if not stored:
            raise StarletteHTTPException(status_code=404)
        return Response(status_code=204)

    if database is not None and sync_observations is not None:
        @app.get(
            "/internal/e2e/sync-observations",
            dependencies=[Depends(internal_service)],
        )
        def e2e_sync_observations() -> dict[str, int]:
            with database.connect() as connection:
                uploads = connection.execute("SELECT received_json FROM uploads").fetchall()
                file_versions = connection.execute(
                    "SELECT count(*) FROM versions WHERE kind = 'file'"
                ).fetchone()[0]
                nodes = connection.execute("SELECT count(*) FROM nodes").fetchone()[0]
            return {
                "uploadRequests": sync_observations.get("upload_requests", 0),
                "pieceRequests": sync_observations.get("piece_requests", 0),
                "commitRequests": sync_observations.get("commit_requests", 0),
                "downloadRangeRequests": sync_observations.get("download_range_requests", 0),
                "uploads": len(uploads),
                "pieces": sum(len(json.loads(row["received_json"])) for row in uploads),
                "fileVersions": file_versions,
                "nodes": nodes,
            }

    # Starlette applies the most recently added middleware outermost. Concealment
    # therefore runs before the body limit, while the named dependency remains on
    # every route for the independently audited route inventory.
    app.add_middleware(BodyLimitMiddleware, default_limit=_MAX_BODY_BYTES)
    app.add_middleware(_InternalConcealmentMiddleware)
    return app
