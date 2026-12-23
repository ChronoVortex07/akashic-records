from __future__ import annotations

from collections.abc import Iterator
from datetime import UTC, datetime, timedelta
from pathlib import Path
from secrets import token_hex
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient

from knowledge_api.accounts.mailer import MemoryMailer
from knowledge_api.app import create_app
from knowledge_api.config import Settings
from knowledge_api.db import Database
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
    secret_key_file = tmp_path / "secret.key"
    secret_key_file.write_bytes(b"s" * 32)
    return Settings(
        tokens_file=tokens_file,
        instance_name="test-instance",
        max_body_bytes=1024,
        request_timeout_s=5.0,
        data_dir=tmp_path,
        secret_key_file=secret_key_file,
    )


@pytest.fixture
def token(tokens_file: Path) -> str:
    _, plaintext = create_token(tokens_file, "test-device")
    return plaintext


@pytest.fixture
def clock() -> FakeClock:
    return FakeClock()


@pytest.fixture
def mailer() -> MemoryMailer:
    return MemoryMailer()


@pytest.fixture
def database(settings: Settings) -> Database:
    database = Database(settings.data_dir / "akashic.db")
    database.migrate()
    return database


@pytest.fixture
def app(settings: Settings, database: Database, clock: FakeClock, mailer: MemoryMailer):
    return create_app(settings, clock=clock, mailer=mailer)


@pytest.fixture
def client(app) -> Iterator[TestClient]:
    with TestClient(app, raise_server_exceptions=False) as c:
        yield c


def auth(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


def legacy_companion_links():
    """Recreate pre-restriction graphs during setup only.

    Omit just the single-level check when inserting old selections. Keep the
    real permission checks, writes, acceptance, projection and revocation.
    """
    return patch("knowledge_api.sync.shares._require_single_level", return_value=None)


def make_share(
    db: Database, vault_id: str, user_id: str, role: str, status: str = "active",
) -> str:
    share_id = token_hex(16)
    with db.connect() as conn:
        conn.execute(
            """INSERT INTO vault_shares
               (id, vault_id, user_id, email, role, status, invited_by,
                created_at, updated_at, expires_at)
               SELECT ?, v.id, u.id, u.email, ?, ?, v.owner_id,
                      v.created_at, v.created_at,
                      strftime('%Y-%m-%dT%H:%M:%SZ', v.created_at, '+30 days')
               FROM vaults AS v CROSS JOIN users AS u
               WHERE v.id = ? AND u.id = ?""",
            (share_id, role, status, vault_id, user_id),
        )
    return share_id
