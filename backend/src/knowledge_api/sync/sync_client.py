"""Client for the live sync server's private Unix-socket API."""

from __future__ import annotations

from pathlib import Path
from typing import Protocol

import httpx2


class SyncUnavailable(RuntimeError):
    """The sync server's internal API could not complete the request."""


class SyncClient(Protocol):
    def kick(
        self,
        kind: str,
        target_id: str,
        *,
        timeout: float | None = None,
    ) -> None: ...

    def flush(self, node_id: str) -> str: ...

    def replace_text(self, node_id: str, text: str) -> str: ...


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
        self._post("/kick", {"kind": kind, "id": target_id}, timeout=timeout)

    def replace_text(self, node_id: str, text: str) -> str:
        try:
            response = self._post(
                f"/documents/{node_id}/replace-text", {"text": text}
            )
            payload = response.json()
            if (
                not isinstance(payload, dict)
                or set(payload) != {"previous_text"}
                or not isinstance(payload["previous_text"], str)
            ):
                raise ValueError("invalid replace-text response")
            return payload["previous_text"]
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

    def _post(
        self,
        path: str,
        body: dict[str, str] | None,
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
            response.raise_for_status()
            return response
        except Exception as exc:
            raise SyncUnavailable("sync service unavailable") from exc
