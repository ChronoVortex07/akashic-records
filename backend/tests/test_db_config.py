from __future__ import annotations

import sqlite3
from pathlib import Path

import pytest

from knowledge_api.config import PIECE_BYTES, ConfigError, Settings
from knowledge_api.db import Database


def test_migrate_from_empty_creates_schema(tmp_path: Path) -> None:
    db = Database(tmp_path / "a.db")

    assert db.migrate() == 9
    with db.connect() as connection:
        tables = {
            row[0]
            for row in connection.execute(
                "select name from sqlite_master where type='table'"
            )
        }

    assert {
        "users",
        "identities",
        "enrolment_requests",
        "invites",
        "auth_flows",
        "device_sessions",
        "refresh_tokens",
        "access_tokens",
        "web_sessions",
        "audit_events",
        "schema_version",
    } <= tables


def test_migrate_is_idempotent(tmp_path: Path) -> None:
    db = Database(tmp_path / "a.db")

    assert db.migrate() == 9
    assert db.migrate() == 9
    with db.connect() as connection:
        applied = connection.execute(
            "select version from schema_version order by version"
        ).fetchall()

    assert [row[0] for row in applied] == [1, 2, 3, 4, 5, 6, 7, 8, 9]


def test_foreign_keys_enforced(tmp_path: Path) -> None:
    db = Database(tmp_path / "a.db")
    db.migrate()

    with pytest.raises(sqlite3.IntegrityError), db.connect() as connection:
        connection.execute(
            """insert into identities
               (id, user_id, provider, subject, email_verified, created_at)
               values (?, ?, ?, ?, ?, ?)""",
            ("identity", "missing-user", "email", "a@example.com", 1, "2026-12-02T00:00:00Z"),
        )


def test_only_one_owner(tmp_path: Path) -> None:
    db = Database(tmp_path / "a.db")
    db.migrate()

    with db.connect() as connection:
        connection.execute(
            """insert into users
               (id, display_name, role, status, quota_bytes, created_at, updated_at)
               values (?, ?, 'owner', 'active', ?, ?, ?)""",
            ("first-owner", "First", 1024, "2026-12-02T00:00:00Z", "2026-12-02T00:00:00Z"),
        )

    with pytest.raises(sqlite3.IntegrityError), db.connect() as connection:
        connection.execute(
            """insert into users
               (id, display_name, role, status, quota_bytes, created_at, updated_at)
               values (?, ?, 'owner', 'active', ?, ?, ?)""",
            ("second-owner", "Second", 1024, "2026-12-02T00:00:00Z", "2026-12-02T00:00:00Z"),
        )


def test_join_mode_rejects_unknown() -> None:
    with pytest.raises(ConfigError):
        Settings.from_env({"KAPI_JOIN_MODE": "anyone"})


def test_public_url_must_be_https_unless_loopback() -> None:
    with pytest.raises(ConfigError):
        Settings.from_env({"KAPI_PUBLIC_URL": "http://example.com"})

    settings = Settings.from_env({"KAPI_PUBLIC_URL": "http://127.0.0.1:8792/"})

    assert settings.public_url == "http://127.0.0.1:8792"


def test_file_email_backend_needs_insecure_flag() -> None:
    with pytest.raises(ConfigError):
        Settings.from_env({"KAPI_EMAIL_BACKEND": "file"})

    settings = Settings.from_env(
        {
            "KAPI_EMAIL_BACKEND": "file",
            "KAPI_ALLOW_INSECURE_TEST_FEATURES": "true",
        }
    )

    assert settings.email_backend == "file"


def test_attachment_settings_defaults_and_staging_dir(tmp_path: Path) -> None:
    settings = Settings.from_env({"KAPI_DATA_DIR": str(tmp_path)})

    assert settings.max_file_bytes == 268_435_456
    assert settings.mobile_download_bytes == 20_971_520
    assert settings.file_request_timeout_s == 60.0
    assert settings.staging_dir == tmp_path / "staging"
    assert PIECE_BYTES == 4_194_304


@pytest.mark.parametrize("value", ["1048575", "2147483649"])
def test_max_file_bytes_enforces_bounds(value: str) -> None:
    with pytest.raises(ConfigError):
        Settings.from_env({"KAPI_MAX_FILE_BYTES": value})


@pytest.mark.parametrize("value", ["-1", "1048577"])
def test_mobile_download_bytes_enforces_max_file_size(value: str) -> None:
    with pytest.raises(ConfigError):
        Settings.from_env(
            {
                "KAPI_MAX_FILE_BYTES": "1048576",
                "KAPI_MOBILE_DOWNLOAD_BYTES": value,
            }
        )


def test_attachment_setting_overrides() -> None:
    settings = Settings.from_env(
        {
            "KAPI_MAX_FILE_BYTES": "1048576",
            "KAPI_MOBILE_DOWNLOAD_BYTES": "1048576",
            "KAPI_FILE_REQUEST_TIMEOUT_S": "30.5",
        }
    )

    assert settings.max_file_bytes == 1_048_576
    assert settings.mobile_download_bytes == 1_048_576
    assert settings.file_request_timeout_s == 30.5
