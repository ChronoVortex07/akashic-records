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

    def replace_text(self, node_id: str, text: str) -> None: ...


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

    def replace_text(self, node_id: str, text: str) -> None:
        self._post(f"/documents/{node_id}/replace-text", {"text": text})

    def _post(
        self,
        path: str,
        body: dict[str, str],
        *,
        timeout: float | None = None,
    ) -> None:
        try:
            kwargs: dict[str, object] = {"json": body}
            if timeout is not None:
                kwargs["timeout"] = timeout
            response = self._client.post(path, **kwargs)
            response.raise_for_status()
        except Exception as exc:
            raise SyncUnavailable("sync service unavailable") from exc
