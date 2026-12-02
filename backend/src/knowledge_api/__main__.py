"""Server entrypoint: ``python -m knowledge_api``."""

from __future__ import annotations

import asyncio
import logging
import os
from pathlib import Path
from typing import Any

import uvicorn

from .app import create_app
from .config import Settings
from .db import Database
from .logs import configure_logging


class _UnixSocketServer(uvicorn.Server):
    async def startup(self, sockets: list[Any] | None = None) -> None:
        await super().startup(sockets=sockets)
        if self.started and self.config.uds is not None:
            Path(self.config.uds).chmod(0o660)


def _server_options(settings: Settings) -> dict[str, Any]:
    return {
        "log_config": None,
        "access_log": False,
        "server_header": False,
        "proxy_headers": False,
        "timeout_keep_alive": 5,
        "limit_concurrency": settings.max_connections,
        "h11_max_incomplete_event_size": 16 * 1024,
    }


def build_servers(
    settings: Settings,
    app: Any,
    internal_app: Any | None,
) -> list[uvicorn.Server]:
    public_config = uvicorn.Config(
        app,
        host=os.environ.get("KAPI_HOST", "0.0.0.0"),
        port=int(os.environ.get("KAPI_PORT", "8080")),
        ws="wsproto",
        **_server_options(settings),
    )
    servers: list[uvicorn.Server] = [uvicorn.Server(public_config)]
    if settings.sync_enabled:
        if internal_app is None or settings.internal_socket is None:
            raise RuntimeError("sync is enabled without an internal application")
        internal_config = uvicorn.Config(
            internal_app,
            host=None,  # type: ignore[arg-type]
            port=None,  # type: ignore[arg-type]
            uds=str(settings.internal_socket),
            ws="none",
            **_server_options(settings),
        )
        servers.append(_UnixSocketServer(internal_config))
    return servers


async def _serve_all(servers: list[uvicorn.Server]) -> None:
    await asyncio.gather(*(server.serve() for server in servers))


def main() -> None:
    settings = Settings.from_env()
    configure_logging(settings.log_level)
    log = logging.getLogger("knowledge_api")
    database = Database(settings.data_dir / "akashic.db")
    schema_version = database.migrate()
    log.info(f"database schema version {schema_version}")
    app = create_app(settings)
    active, error = app.token_store.status()
    if error is not None:
        log.error(f"tokens file unusable: {error}; protected endpoints will answer 503")
    elif active == 0:
        log.warning("no active device tokens; protected endpoints will reject every request")
    else:
        log.info(f"loaded {active} active device token(s)")
    # 0.0.0.0 is the container-internal interface; exposure is decided by compose
    # (loopback-published locally, unpublished on the `edge` network in production).
    if settings.sync_enabled:
        servers = build_servers(
            settings,
            app,
            app.internal_app,
        )
        asyncio.run(_serve_all(servers))
        return
    uvicorn.run(
        app,
        host=os.environ.get("KAPI_HOST", "0.0.0.0"),
        port=int(os.environ.get("KAPI_PORT", "8080")),
        ws="wsproto",
        **_server_options(settings),
    )


if __name__ == "__main__":
    main()
