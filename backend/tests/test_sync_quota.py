from __future__ import annotations

import sqlite3

import pytest

from knowledge_api.db import Database
from knowledge_api.sync.quota import (
    QuotaExceeded,
    holds_blob,
    recompute,
    require_room,
    vault_owner,
)


OWNER_ID = "01" * 16
OTHER_ID = "02" * 16
VAULT_ID = "10" * 16
OTHER_VAULT_ID = "20" * 16
NOW = "2026-12-03T00:00:00.000Z"


def _id(number: int) -> str:
    return f"{number:032x}"


@pytest.fixture
def quota_database(database: Database) -> Database:
    with database.connect() as conn:
        conn.executemany(
            """INSERT INTO users
               (id, email, display_name, role, status, plan, quota_bytes,
                used_bytes, created_at, updated_at)
               VALUES (?, ?, ?, ?, 'active', 'default', 1000, 0, ?, ?)""",
            [
                (OWNER_ID, "owner@example.com", "Owner", "owner", NOW, NOW),
                (OTHER_ID, "other@example.com", "Other", "member", NOW, NOW),
            ],
        )
        conn.executemany(
            """INSERT INTO vaults(id, owner_id, name, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?)""",
            [
                (VAULT_ID, OWNER_ID, "Personal", NOW, NOW),
                (OTHER_VAULT_ID, OTHER_ID, "Other", NOW, NOW),
            ],
        )
    return database


def _insert_node(
    conn: sqlite3.Connection,
    node_id: str,
    vault_id: str,
    *,
    kind: str = "file",
    deleted_at: str | None = None,
) -> None:
    suffix = ".md" if kind == "note" else ".bin"
    name = f"{node_id}{suffix}"
    conn.execute(
        """INSERT INTO nodes
           (id, vault_id, name, name_key, kind, created_at, updated_at, deleted_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
        (node_id, vault_id, name, name, kind, NOW, NOW, deleted_at),
    )


def _insert_version(
    conn: sqlite3.Connection,
    version_id: str,
    node_id: str,
    sha256: str,
    size: int,
    *,
    kind: str = "file",
) -> None:
    conn.execute(
        "INSERT OR IGNORE INTO blobs(sha256, size, created_at) VALUES (?, ?, ?)",
        (sha256, size, NOW),
    )
    reason = "upload" if kind == "file" else "idle"
    conn.execute(
        """INSERT INTO versions
           (id, node_id, created_at, kind, reason, sha256, size)
           VALUES (?, ?, ?, ?, ?, ?, ?)""",
        (version_id, node_id, NOW, kind, reason, sha256, size),
    )


def _insert_document(
    conn: sqlite3.Connection,
    node_id: str,
    state: bytes,
) -> None:
    conn.execute(
        "INSERT INTO documents(node_id, state, updated_at) VALUES (?, ?, ?)",
        (node_id, state, NOW),
    )


def _insert_upload(
    conn: sqlite3.Connection,
    upload_number: int,
    vault_id: str,
    node_id: str,
    size: int,
    *,
    status: str,
) -> None:
    conn.execute(
        """INSERT INTO uploads
           (id, intent_id, vault_id, node_id, user_id, device_session_id, sha256, size,
            status, created_at, last_activity_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
        (
            _id(upload_number),
            _id(upload_number),
            vault_id,
            node_id,
            OWNER_ID,
            _id(upload_number + 1000),
            f"{upload_number:064x}",
            size,
            status,
            NOW,
            NOW,
        ),
    )


def test_recompute_counts_distinct_blobs_once(quota_database: Database) -> None:
    shared_sha256 = "aa" * 32
    with quota_database.connect() as conn:
        _insert_node(conn, _id(1), VAULT_ID)
        _insert_node(conn, _id(2), VAULT_ID)
        _insert_node(conn, _id(3), VAULT_ID, kind="note")
        _insert_version(conn, _id(101), _id(1), shared_sha256, 41)
        _insert_version(conn, _id(102), _id(2), shared_sha256, 41)
        _insert_version(
            conn,
            _id(103),
            _id(3),
            shared_sha256,
            41,
            kind="text",
        )

        assert recompute(conn, OWNER_ID) == 41
        stored = conn.execute(
            "SELECT used_bytes FROM users WHERE id = ?", (OWNER_ID,)
        ).fetchone()

    assert stored is not None
    assert stored["used_bytes"] == 41


def test_thumbnail_counts_in_quota_once(quota_database: Database) -> None:
    file_sha256 = "ab" * 32
    thumbnail_sha256 = "cd" * 32
    with quota_database.connect() as conn:
        _insert_node(conn, _id(4), VAULT_ID)
        _insert_node(conn, _id(5), VAULT_ID)
        _insert_version(conn, _id(104), _id(4), file_sha256, 41)
        _insert_version(conn, _id(105), _id(5), file_sha256, 41)
        _insert_version(conn, _id(106), _id(5), file_sha256, 41)
        conn.execute(
            "INSERT INTO blobs(sha256, size, created_at) VALUES (?, 7, ?)",
            (thumbnail_sha256, NOW),
        )
        conn.executemany(
            """INSERT INTO thumbnails(version_id, sha256, size, created_at)
               VALUES (?, ?, ?, ?)""",
            (
                (_id(104), file_sha256, 41, NOW),
                (_id(105), thumbnail_sha256, 7, NOW),
                (_id(106), thumbnail_sha256, 7, NOW),
            ),
        )

        assert recompute(conn, OWNER_ID) == 48
        stored = conn.execute(
            "SELECT used_bytes FROM users WHERE id = ?", (OWNER_ID,)
        ).fetchone()

    assert stored is not None
    assert stored["used_bytes"] == 48


def test_recompute_includes_trashed_nodes_and_doc_state_and_open_uploads(
    quota_database: Database,
) -> None:
    with quota_database.connect() as conn:
        _insert_node(conn, _id(10), VAULT_ID, deleted_at=NOW)
        _insert_node(conn, _id(11), VAULT_ID, kind="note")
        _insert_node(conn, _id(12), VAULT_ID)
        _insert_version(conn, _id(110), _id(10), "bb" * 32, 40)
        _insert_document(conn, _id(11), b"state")
        _insert_upload(conn, 201, VAULT_ID, _id(12), 7, status="open")
        _insert_upload(conn, 202, VAULT_ID, _id(12), 11, status="committing")
        _insert_upload(conn, 203, VAULT_ID, _id(12), 13, status="committed")

        assert recompute(conn, OWNER_ID) == 40 + 5 + 7 + 11


def test_recompute_ignores_other_owners_vaults(quota_database: Database) -> None:
    with quota_database.connect() as conn:
        _insert_node(conn, _id(20), VAULT_ID)
        _insert_node(conn, _id(21), VAULT_ID, kind="note")
        _insert_node(conn, _id(22), OTHER_VAULT_ID)
        _insert_node(conn, _id(23), OTHER_VAULT_ID, kind="note")
        _insert_node(conn, _id(24), OTHER_VAULT_ID)
        _insert_version(conn, _id(120), _id(20), "cc" * 32, 10)
        _insert_version(conn, _id(121), _id(22), "dd" * 32, 100)
        _insert_document(conn, _id(21), b"abc")
        _insert_document(conn, _id(23), b"ignored")
        _insert_upload(conn, 301, VAULT_ID, _id(20), 5, status="open")
        _insert_upload(conn, 302, OTHER_VAULT_ID, _id(24), 50, status="open")

        assert recompute(conn, OWNER_ID) == 10 + 3 + 5


def test_holds_blob_is_scoped_to_owner(quota_database: Database) -> None:
    sha256 = "ee" * 32
    with quota_database.connect() as conn:
        _insert_node(conn, _id(30), OTHER_VAULT_ID)
        _insert_version(conn, _id(130), _id(30), sha256, 17)

        assert vault_owner(conn, VAULT_ID) == OWNER_ID
        assert vault_owner(conn, OTHER_VAULT_ID) == OTHER_ID
        assert holds_blob(conn, OWNER_ID, sha256) is False
        assert holds_blob(conn, OTHER_ID, sha256) is True


def test_require_room_allows_zero_new_bytes_at_quota(
    quota_database: Database,
) -> None:
    with quota_database.connect() as conn:
        conn.execute(
            "UPDATE users SET used_bytes = 1000 WHERE id = ?",
            (OWNER_ID,),
        )

        assert require_room(conn, OWNER_ID, 0) is None


def test_require_room_raises_with_owner_details(quota_database: Database) -> None:
    with quota_database.connect() as conn:
        conn.execute(
            """UPDATE users
               SET display_name = 'Storage Owner', used_bytes = 991
               WHERE id = ?""",
            (OWNER_ID,),
        )

        with pytest.raises(QuotaExceeded) as caught:
            require_room(conn, OWNER_ID, 10)

    assert caught.value.used_bytes == 991
    assert caught.value.quota_bytes == 1000
    assert caught.value.owner_user_id == OWNER_ID
    assert caught.value.owner_display_name == "Storage Owner"
