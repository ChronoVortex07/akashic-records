"""Server entrypoint: ``python -m knowledge_api``."""

from __future__ import annotations

import logging
import os

import uvicorn

from .app import create_app
from .config import Settings
from .db import Database
from .logs import configure_logging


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
    uvicorn.run(
        app,
        host=os.environ.get("KAPI_HOST", "0.0.0.0"),
        port=int(os.environ.get("KAPI_PORT", "8080")),
        log_config=None,
        access_log=False,
        server_header=False,
        proxy_headers=False,
        timeout_keep_alive=5,
        limit_concurrency=64,
        h11_max_incomplete_event_size=16 * 1024,
    )


if __name__ == "__main__":
    main()
