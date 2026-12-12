"""Client for the live sync server's private Unix-socket API."""

from __future__ import annotations

from collections.abc import Sequence
from pathlib import Path
from typing import Protocol

import httpx2


class SyncUnavailable(RuntimeError):
    """The sync server's internal API could not complete the request."""


class RestoreDenied(Exception):
    """The restore actor lost access before the replacement committed."""


class SyncClient(Protocol):
    def kick(
        self,
        kind: str,
        target_id: str,
        *,
        timeout: float | None = None,
    ) -> None: ...

    def flush(self, node_id: str) -> str: ...

    def flush_dirty(self, node_ids: Sequence[str], *, timeout: float) -> None: ...

    def replace_text(self, node_id: str, text: str, *, user_id: str, session_id: str) -> str: ...


class UnixSyncClient:
    def __init__(self, socket_path: Path, secret: bytes) -> None:
        try:
            authorization = "Bearer " + secret.hex()
            transport = httpx2.HTTPTransport(uds=str(socket_path))
            self._client = httpx2.Client(
                transport=transport,
                base_url="http://sync.internal",
                headers={"Authorization": authorization},
                timeout=3.0,
            )
        except Exception as exc:
            raise SyncUnavailable("sync service unavailable") from exc

    def kick(
        self,
        kind: str,
        target_id: str,
        *,
        timeout: float | None = None,
    ) -> None:
        canonical_kind = "user_root" if kind == "user_vault" else kind
        self._post(
            "/kick",
            {"kind": canonical_kind, "id": target_id},
            timeout=timeout,
        )

    def replace_text(self, node_id: str, text: str, *, user_id: str, session_id: str) -> str:
        try:
            response = self._post(
                f"/documents/{node_id}/replace-text",
                {"text": text, "user_id": user_id, "session_id": session_id},
            )
            payload = response.json()
            if (
                not isinstance(payload, dict)
                or set(payload) != {"previous_text"}
                or not isinstance(payload["previous_text"], str)
            ):
                raise ValueError("invalid replace-text response")
            return payload["previous_text"]
        except RestoreDenied:
            raise
        except Exception as exc:
            raise SyncUnavailable("sync service unavailable") from exc

    def flush(self, node_id: str) -> str:
        try:
            response = self._post(f"/documents/{node_id}/flush", None)
            payload = response.json()
            if (
                not isinstance(payload, dict)
                or set(payload) != {"text"}
                or not isinstance(payload["text"], str)
            ):
                raise ValueError("invalid flush response")
            return payload["text"]
        except Exception as exc:
            raise SyncUnavailable("sync service unavailable") from exc

    def flush_dirty(self, node_ids: Sequence[str], *, timeout: float) -> None:
        try:
            response = self._post(
                "/documents/flush-dirty", {"node_ids": list(node_ids)}, timeout=timeout,
            )
            if response.status_code != 200 or response.json() != {}:
                raise ValueError("invalid flush-dirty response")
        except Exception as exc:
            raise SyncUnavailable("sync service unavailable") from exc

    def _post(
        self,
        path: str,
        body: dict[str, object] | None,
        *,
        timeout: float | None = None,
    ) -> httpx2.Response:
        try:
            kwargs: dict[str, object] = {}
            if body is not None:
                kwargs["json"] = body
            if timeout is not None:
                kwargs["timeout"] = timeout
            response = self._client.post(path, **kwargs)
            if response.status_code == 403 and path.endswith("/replace-text"):
                raise RestoreDenied()
            response.raise_for_status()
            return response
        except RestoreDenied:
            raise
        except Exception as exc:
            raise SyncUnavailable("sync service unavailable") from exc
