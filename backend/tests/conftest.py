from __future__ import annotations

from collections.abc import Iterator
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from knowledge_api.app import create_app
from knowledge_api.config import Settings
from knowledge_api.tokens import create_token

REPO_ROOT = Path(__file__).resolve().parents[2]
CONTRACTS = REPO_ROOT / "contracts"


class FakeClock:
    def __init__(self, now: datetime | None = None):
        current = now or datetime(2026, 1, 1, tzinfo=UTC)
        if current.tzinfo is None or current.utcoffset() is None:
            raise ValueError("datetime must be timezone-aware")
        self._now = current.astimezone(UTC)

    def now(self) -> datetime:
        return self._now

    def advance(self, seconds: float) -> None:
        self._now += timedelta(seconds=seconds)


@pytest.fixture
def tokens_file(tmp_path: Path) -> Path:
    return tmp_path / "tokens.json"


@pytest.fixture
def settings(tokens_file: Path, tmp_path: Path) -> Settings:
    return Settings(
        tokens_file=tokens_file,
        instance_name="test-instance",
        max_body_bytes=1024,
        request_timeout_s=5.0,
        data_dir=tmp_path,
    )


@pytest.fixture
def token(tokens_file: Path) -> str:
    _, plaintext = create_token(tokens_file, "test-device")
    return plaintext


@pytest.fixture
def client(settings: Settings) -> Iterator[TestClient]:
    with TestClient(create_app(settings), raise_server_exceptions=False) as c:
        yield c


def auth(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}
