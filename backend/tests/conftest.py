from __future__ import annotations

from collections.abc import Iterator
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from knowledge_api.app import create_app
from knowledge_api.config import Settings
from knowledge_api.tokens import create_token

REPO_ROOT = Path(__file__).resolve().parents[2]
CONTRACTS = REPO_ROOT / "contracts"


@pytest.fixture
def tokens_file(tmp_path: Path) -> Path:
    return tmp_path / "tokens.json"


@pytest.fixture
def settings(tokens_file: Path) -> Settings:
    return Settings(tokens_file=tokens_file, instance_name="test-instance", max_body_bytes=1024, request_timeout_s=5.0)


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
