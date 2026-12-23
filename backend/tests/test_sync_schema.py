from __future__ import annotations

import sqlite3
from pathlib import Path

import pytest

from knowledge_api.db import Database
from knowledge_api.sync import node_rows


NOW = "2026-12-03T00:00:00Z"

SYNC_COLUMNS = {
    "vault_shares": [
        "id", "vault_id", "user_id", "email", "role", "status", "invited_by",
        "created_at", "updated_at", "expires_at", "group_id", "grant_origin", "independent_role",
        "direct_role", "legacy_role",
    ],
    "vaults": [
        "id",
        "owner_id",
        "name",
        "created_at",
        "updated_at",
        "kind",
        "deleted_at",
        "deleted_by_session",
        "purge_after",
        "min_client_revision",
        "parent_root_id",
        "mount_node_id",
        "trash_batch",
    ],
    "nodes": [
        "id",
        "vault_id",
        "parent_id",
        "name",
        "name_key",
        "kind",
        "revision",
        "created_at",
        "updated_at",
        "deleted_at",
        "deleted_by_session",
        "trash_batch",
        "trash_root",
        "original_parent_id",
        "purge_after",
        "current_version_id",
        "content_seq",
        "mount_root_id",
    ],
    "documents": [
        "node_id",
        "state",
        "text_sha256",
        "text_size",
        "updated_at",
        "changed_at",
        "last_snapshot_at",
        "last_snapshot_sha256",
        "pending_editors_json",
    ],
    "versions": [
        "id",
        "node_id",
        "created_at",
        "kind",
        "reason",
        "author_user_id",
        "device_session_id",
        "sha256",
        "size",
        "content_seq",
    ],
    "uploads": [
        "id",
        "intent_id",
        "vault_id",
        "node_id",
        "user_id",
        "device_session_id",
        "sha256",
        "size",
        "base_version_id",
        "received_json",
        "status",
        "version_id",
        "replaced_version_id",
        "created_at",
        "last_activity_at",
        "announced_received",
        "announced_at",
    ],
    "cancelled_upload_intents": ["device_session_id", "intent_id", "cancelled_at"],
    "thumbnails": ["node_id", "content_sha256", "sha256", "size", "created_at"],
    "blobs": ["sha256", "size", "created_at"],
    "feed_events": ["vault_id", "seq", "node_id", "kind", "at"],
    "vault_feed_state": ["vault_id", "sequence", "prune_watermark"],
    "placements": ["user_id", "root_id", "path", "updated_at"],
    "account_feed_state": ["user_id", "sequence", "prune_watermark"],
    "account_feed_events": [
        "user_id",
        "seq",
        "kind",
        "root_id",
        "at",
        "nested",
    ],
    "tree_ops": [
        "device_session_id",
        "op_id",
        "vault_id",
        "result_json",
        "created_at",
    ],
    "kick_outbox": [
        "id",
        "kind",
        "target_id",
        "created_at",
        "attempts",
        "next_attempt_at",
        "done_at",
    ],
    "split_intents": [
        "intent_id", "user_id", "root_id", "node_id", "new_root_id", "created_at",
    ],
    "companions": ["root_id", "lead_root_id", "created_at"],
    "companion_coverage": ["lead_share_id", "companion_share_id", "role"],
}


def test_migrate_from_empty_creates_sync_schema(tmp_path: Path) -> None:
    database = Database(tmp_path / "sync.db")

    assert database.migrate() == 10
    with database.connect() as connection:
        tables = {
            row[0]
            for row in connection.execute(
                "select name from sqlite_master where type = 'table'"
            )
        }
        columns = {
            table: [row[1] for row in connection.execute(f"pragma table_info({table})")]
            for table in SYNC_COLUMNS
        }
        versions = connection.execute(
            "select version from schema_version order by version"
        ).fetchall()

    assert SYNC_COLUMNS.keys() <= tables
    assert columns == SYNC_COLUMNS
    assert [row[0] for row in versions] == list(range(1, 11))


def test_migrate_from_schema_one_preserves_users_and_sessions(tmp_path: Path) -> None:
    database = Database(tmp_path / "sync.db")
    migration = (
        Path(__file__).resolve().parents[1]
        / "src"
        / "knowledge_api"
        / "db"
        / "migrations"
        / "0001_accounts.sql"
    )
    with database.connect() as connection:
        connection.execute(
            """create table schema_version (
                   version integer primary key,
                   applied_at text not null
               )"""
        )
        connection.executescript(
            f"BEGIN IMMEDIATE;\n{migration.read_text(encoding='utf-8')}"
        )
        connection.execute(
            "insert into schema_version(version, applied_at) values (1, ?)", (NOW,)
        )
        _insert_user(connection)
        _insert_session(connection)

    assert database.migrate() == 10
    with database.connect() as connection:
        user = connection.execute(
            "select id, display_name from users where id = 'user-1'"
        ).fetchone()
        session = connection.execute(
            "select id, user_id from device_sessions where id = 'session-1'"
        ).fetchone()

    assert tuple(user) == ("user-1", "User One")
    assert tuple(session) == ("session-1", "user-1")


def test_migrate_from_schema_two_preserves_feed_and_adds_durable_state(
    tmp_path: Path,
) -> None:
    database = Database(tmp_path / "sync.db")
    migrations = (
        Path(__file__).resolve().parents[1]
        / "src"
        / "knowledge_api"
        / "db"
        / "migrations"
    )
    with database.connect() as connection:
        connection.execute(
            """CREATE TABLE schema_version (
                   version INTEGER PRIMARY KEY,
                   applied_at TEXT NOT NULL
               )"""
        )
        for version, name in ((1, "0001_accounts.sql"), (2, "0002_sync.sql")):
            connection.executescript(
                f"BEGIN IMMEDIATE;\n{(migrations / name).read_text(encoding='utf-8')}"
            )
            connection.execute(
                "INSERT INTO schema_version(version, applied_at) VALUES (?, ?)",
                (version, NOW),
            )
        _insert_user(connection)
        _insert_vault(connection)
        _insert_node(connection, "note-1")
        connection.execute(
            """INSERT INTO feed_events(vault_id, node_id, kind, at)
               VALUES ('vault-1', 'note-1', 'node.upsert', ?)""",
            (NOW,),
        )

    assert database.migrate() == 10
    with database.connect() as connection:
        event = connection.execute(
            """SELECT vault_id, seq, node_id, kind
               FROM feed_events"""
        ).fetchone()
        state = connection.execute(
            """SELECT sequence, prune_watermark
               FROM vault_feed_state WHERE vault_id = 'vault-1'"""
        ).fetchone()

    assert tuple(event) == ("vault-1", 1, "note-1", "node.upsert")
    assert tuple(state) == (1, 0)


def test_migration_0004_from_schema_3_keeps_versions(tmp_path: Path) -> None:
    database = Database(tmp_path / "sync.db")
    migrations = (
        Path(__file__).resolve().parents[1]
        / "src"
        / "knowledge_api"
        / "db"
        / "migrations"
    )
    with database.connect() as connection:
        connection.execute(
            """CREATE TABLE schema_version (
                   version INTEGER PRIMARY KEY,
                   applied_at TEXT NOT NULL
               )"""
        )
        for version, name in (
            (1, "0001_accounts.sql"),
            (2, "0002_sync.sql"),
            (3, "0003_feed_state.sql"),
        ):
            connection.executescript(
                f"BEGIN IMMEDIATE;\n{(migrations / name).read_text(encoding='utf-8')}"
            )
            connection.execute(
                "INSERT INTO schema_version(version, applied_at) VALUES (?, ?)",
                (version, NOW),
            )
        _insert_user(connection)
        _insert_session(connection)
        _insert_vault(connection)
        _insert_node(connection, "note-1")
        connection.execute(
            "INSERT INTO blobs(sha256, size, created_at) VALUES (?, 7, ?)",
            ("a" * 64, NOW),
        )
        connection.executemany(
            """INSERT INTO versions
               (id, node_id, created_at, reason, author_user_id,
                device_session_id, sha256, size)
               VALUES (?, 'note-1', ?, ?, 'user-1', 'session-1', ?, 7)""",
            (
                ("version-1", NOW, "idle", "a" * 64),
                ("version-2", NOW, "restored", "a" * 64),
            ),
        )

    assert database.migrate() == 10
    with database.connect() as connection:
        rows = connection.execute(
            """SELECT id, kind, reason, sha256, size, content_seq
               FROM versions ORDER BY id"""
        ).fetchall()
        indexes = {
            row[1]
            for row in connection.execute("PRAGMA index_list(versions)")
        }

    assert [tuple(row) for row in rows] == [
        ("version-1", "text", "idle", "a" * 64, 7, None),
        ("version-2", "text", "restored", "a" * 64, 7, None),
    ]
    assert "versions_sha256" in indexes
    with database.connect() as connection:
        assert connection.execute("SELECT content_seq FROM nodes").fetchone()[0] == 0


def test_migration_0005_from_schema_4(tmp_path: Path) -> None:
    database = Database(tmp_path / "sync.db")
    migrations = (
        Path(__file__).resolve().parents[1]
        / "src"
        / "knowledge_api"
        / "db"
        / "migrations"
    )
    with database.connect() as connection:
        connection.execute(
            """CREATE TABLE schema_version (
                   version INTEGER PRIMARY KEY,
                   applied_at TEXT NOT NULL
               )"""
        )
        for version, name in (
            (1, "0001_accounts.sql"),
            (2, "0002_sync.sql"),
            (3, "0003_feed_state.sql"),
            (4, "0004_attachments.sql"),
        ):
            connection.executescript(
                f"BEGIN IMMEDIATE;\n{(migrations / name).read_text(encoding='utf-8')}"
            )
            connection.execute(
                "INSERT INTO schema_version(version, applied_at) VALUES (?, ?)",
                (version, NOW),
            )
        _insert_user(connection)
        _insert_vault(connection)
        _insert_node(connection, "file-1", name="file.bin", kind="file")
        connection.execute(
            "INSERT INTO blobs(sha256, size, created_at) VALUES (?, 7, ?)",
            ("a" * 64, NOW),
        )
        connection.execute(
            """INSERT INTO versions
               (id, node_id, created_at, kind, reason, sha256, size)
               VALUES ('version-1', 'file-1', ?, 'file', 'upload', ?, 7)""",
            (NOW, "a" * 64),
        )

    assert database.migrate() == 10
    with database.connect() as connection:
        columns = [
            row[1] for row in connection.execute("PRAGMA table_info(thumbnails)")
        ]
        foreign_keys = {
            (row[3], row[2], row[4], row[6])
            for row in connection.execute("PRAGMA foreign_key_list(thumbnails)")
        }
        applied = [
            row[0]
            for row in connection.execute(
                "SELECT version FROM schema_version ORDER BY version"
            )
        ]

    assert columns == ["node_id", "content_sha256", "sha256", "size", "created_at"]
    assert foreign_keys == {
        ("node_id", "nodes", "id", "CASCADE"),
        ("sha256", "blobs", "sha256", "NO ACTION"),
    }
    assert applied == list(range(1, 11))


def test_migration_0006_from_schema_5(tmp_path: Path) -> None:
    database = Database(tmp_path / "sync.db")
    migrations = (
        Path(__file__).resolve().parents[1]
        / "src"
        / "knowledge_api"
        / "db"
        / "migrations"
    )
    with database.connect() as connection:
        connection.execute(
            """CREATE TABLE schema_version (
                   version INTEGER PRIMARY KEY,
                   applied_at TEXT NOT NULL
               )"""
        )
        for version, name in (
            (1, "0001_accounts.sql"),
            (2, "0002_sync.sql"),
            (3, "0003_feed_state.sql"),
            (4, "0004_attachments.sql"),
            (5, "0005_thumbnails.sql"),
        ):
            connection.executescript(
                f"BEGIN IMMEDIATE;\n{(migrations / name).read_text(encoding='utf-8')}"
            )
            connection.execute(
                "INSERT INTO schema_version(version, applied_at) VALUES (?, ?)",
                (version, NOW),
            )
        _insert_user(connection)
        _insert_session(connection)
        _insert_vault(connection)
        _insert_node(connection, "file-1", name="file.bin", kind="file")
        content_sha256 = "a" * 64
        thumbnail_sha256 = "b" * 64
        earlier_thumbnail_sha256 = "c" * 64
        earlier = "2026-12-02T00:00:00Z"
        connection.executemany(
            "INSERT INTO blobs(sha256, size, created_at) VALUES (?, ?, ?)",
            (
                (content_sha256, 7, NOW),
                (thumbnail_sha256, 11, NOW),
                (earlier_thumbnail_sha256, 12, earlier),
            ),
        )
        connection.executemany(
            """INSERT INTO versions
               (id, node_id, created_at, kind, reason, sha256, size)
               VALUES (?, 'file-1', ?, 'file', 'upload', ?, 7)""",
            (
                ("version-1", NOW, content_sha256),
                ("version-2", earlier, content_sha256),
            ),
        )
        connection.executemany(
            """INSERT INTO thumbnails(version_id, sha256, size, created_at)
               VALUES (?, ?, ?, ?)""",
            (
                ("version-1", thumbnail_sha256, 11, NOW),
                ("version-2", earlier_thumbnail_sha256, 12, earlier),
            ),
        )
        connection.execute(
            """INSERT INTO uploads
               (id, intent_id, vault_id, node_id, user_id, device_session_id,
                sha256, size, created_at, last_activity_at)
               VALUES ('upload-1', 'intent-1', 'vault-1', 'file-1', 'user-1',
                       'session-1', ?, 7, ?, ?)""",
            (content_sha256, NOW, NOW),
        )
        before_pairs = connection.execute(
            """SELECT count(*)
               FROM (
                   SELECT DISTINCT v.node_id, v.sha256
                   FROM thumbnails AS t
                   JOIN versions AS v ON v.id = t.version_id
               )"""
        ).fetchone()[0]

    assert database.migrate() == 10
    with database.connect() as connection:
        rows = connection.execute(
            """SELECT node_id, content_sha256, sha256, size, created_at
               FROM thumbnails"""
        ).fetchall()
        upload = connection.execute(
            """SELECT announced_received, announced_at
               FROM uploads WHERE id = 'upload-1'"""
        ).fetchone()
        primary_key = [
            row[1]
            for row in connection.execute("PRAGMA table_info(thumbnails)")
            if row[5] > 0
        ]

    assert len(rows) == before_pairs
    assert [tuple(row) for row in rows] == [
        ("file-1", content_sha256, earlier_thumbnail_sha256, 12, earlier)
    ]
    assert tuple(upload) == (0, None)
    assert primary_key == ["node_id", "content_sha256"]


@pytest.mark.parametrize("keep_rows", [True, False], ids=["pending-and-done", "empty"])
def test_migration_0007_from_schema_6(tmp_path: Path, keep_rows: bool) -> None:
    database = Database(tmp_path / "sync.db")
    with database.connect() as conn:
        conn.execute(
            "CREATE TABLE schema_version (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)"
        )
        for version, path in Database._migrations():
            if version > 6:
                break
            conn.executescript(f"BEGIN IMMEDIATE;\n{path.read_text(encoding='utf-8')}")
            conn.execute("INSERT INTO schema_version VALUES (?, ?)", (version, NOW))
        _insert_user(conn)
        _insert_session(conn)
        _insert_vault(conn)
        _insert_node(conn, "note-1")
        conn.executemany(
            """INSERT INTO kick_outbox
               (id, kind, target_id, created_at, attempts, next_attempt_at, done_at)
               VALUES (?, ?, ?, ?, ?, ?, ?)""",
            [(5, "session", "old-session", NOW, 2, NOW, None),
             (12, "node", "old-note", NOW, 3, NOW, NOW),
             (100, "user", "old-user", NOW, 0, NOW, None)],
        )
        conn.execute("DELETE FROM kick_outbox WHERE id = 100")
        if not keep_rows:
            conn.execute("DELETE FROM kick_outbox")
        before = [tuple(row) for row in conn.execute("SELECT * FROM kick_outbox ORDER BY id")]
        triggers = dict(conn.execute(
            "SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name LIKE '%_kick'"
        ))

    assert database.migrate() == 10
    assert database.migrate() == 10
    with database.connect() as conn:
        assert [tuple(row) for row in conn.execute("SELECT * FROM kick_outbox ORDER BY id")] == before
        assert dict(conn.execute(
            "SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name LIKE '%_kick'"
        )) == triggers
        assert conn.execute(
            "SELECT seq FROM sqlite_sequence WHERE name = 'kick_outbox'"
        ).fetchone()[0] == 100
        conn.execute(
            """INSERT INTO kick_outbox(kind, target_id, created_at, next_attempt_at)
               VALUES ('user_vault', 'user-1:vault-1', ?, ?)""", (NOW, NOW),
        )
        conn.execute("UPDATE device_sessions SET revoked_at = ? WHERE id = 'session-1'", (NOW,))
        conn.execute("UPDATE users SET status = 'suspended' WHERE id = 'user-1'")
        conn.execute("UPDATE nodes SET deleted_at = ? WHERE id = 'note-1'", (NOW,))
        assert [tuple(row) for row in conn.execute(
            "SELECT id, kind, target_id FROM kick_outbox WHERE id > 100 ORDER BY id"
        )] == [
            (101, "user_vault", "user-1:vault-1"),
            (102, "session", "session-1"),
            (103, "user", "user-1"),
            (104, "node", "note-1"),
        ]
        assert conn.execute("PRAGMA foreign_key_check").fetchall() == []
        with pytest.raises(sqlite3.IntegrityError):
            conn.execute(
                """INSERT INTO kick_outbox(kind, target_id, created_at, next_attempt_at)
                   VALUES ('unknown', 'target', ?, ?)""", (NOW, NOW),
            )


def test_migration_0008_from_schema_7(tmp_path: Path) -> None:
    database = Database(tmp_path / "sync.db")
    preserved_tables = (
        "nodes",
        "documents",
        "versions",
        "vault_shares",
        "vault_feed_state",
        "feed_events",
        "uploads",
        "thumbnails",
    )
    with database.connect() as conn:
        conn.execute(
            "CREATE TABLE schema_version (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)"
        )
        for version, path in Database._migrations():
            if version > 7:
                break
            conn.executescript(f"BEGIN IMMEDIATE;\n{path.read_text(encoding='utf-8')}")
            conn.execute("INSERT INTO schema_version VALUES (?, ?)", (version, NOW))

        _insert_user(conn)
        _insert_session(conn)
        _insert_vault(conn)
        _insert_node(conn, "note-1")
        _insert_node(conn, "file-1", name="file.bin", kind="file")
        conn.execute(
            """INSERT INTO documents
               (node_id, state, updated_at, pending_editors_json)
               VALUES ('note-1', X'010203', ?, '[]')""",
            (NOW,),
        )
        conn.execute(
            "INSERT INTO blobs(sha256, size, created_at) VALUES (?, 3, ?)",
            ("a" * 64, NOW),
        )
        conn.execute(
            """INSERT INTO versions
               (id, node_id, created_at, kind, reason, author_user_id,
                device_session_id, sha256, size, content_seq)
               VALUES ('version-1', 'file-1', ?, 'file', 'upload', 'user-1',
                       'session-1', ?, 3, 1)""",
            (NOW, "a" * 64),
        )
        conn.execute(
            """INSERT INTO vault_shares
               (id, vault_id, user_id, email, role, status, invited_by,
                created_at, updated_at, expires_at)
               VALUES ('share-1', 'vault-1', 'user-1', 'user@example.com',
                       'viewer', 'active', 'user-1', ?, ?, ?)""",
            (NOW, NOW, "2027-12-03T00:00:00Z"),
        )
        conn.execute(
            """INSERT INTO feed_events(vault_id, seq, node_id, kind, at)
               VALUES ('vault-1', 7, 'note-1', 'node.upsert', ?)""",
            (NOW,),
        )
        conn.execute(
            """UPDATE vault_feed_state
               SET sequence = 7, prune_watermark = 2
               WHERE vault_id = 'vault-1'"""
        )
        conn.execute(
            """INSERT INTO uploads
               (id, intent_id, vault_id, node_id, user_id, device_session_id,
                sha256, size, base_version_id, received_json, status,
                version_id, replaced_version_id, created_at, last_activity_at,
                announced_received, announced_at)
               VALUES ('upload-1', 'intent-1', 'vault-1', 'file-1', 'user-1',
                       'session-1', ?, 3, NULL, '[0]', 'open', NULL, NULL,
                       ?, ?, 1, ?)""",
            ("a" * 64, NOW, NOW, NOW),
        )
        conn.execute(
            """INSERT INTO thumbnails
               (node_id, content_sha256, sha256, size, created_at)
               VALUES ('file-1', ?, ?, 3, ?)""",
            ("a" * 64, "a" * 64, NOW),
        )
        conn.executemany(
            """INSERT INTO kick_outbox
               (id, kind, target_id, created_at, attempts, next_attempt_at, done_at)
               VALUES (?, ?, ?, ?, ?, ?, ?)""",
            (
                (41, "user_vault", "user-1:vault-1", NOW, 2, NOW, None),
                (90, "node", "note-1", NOW, 1, NOW, NOW),
            ),
        )
        conn.execute("DELETE FROM kick_outbox WHERE id = 90")

        before_vaults = [tuple(row) for row in conn.execute(
            "SELECT id, owner_id, name, created_at, updated_at FROM vaults ORDER BY id"
        )]
        before = {
            table: [tuple(row) for row in conn.execute(f"SELECT * FROM {table} ORDER BY rowid")]
            for table in preserved_tables
        }
        before_kicks = [tuple(row) for row in conn.execute(
            "SELECT * FROM kick_outbox ORDER BY id"
        )]
        before_sequence = dict(conn.execute("SELECT name, seq FROM sqlite_sequence"))

    assert database.migrate() == 10
    with database.connect() as conn:
        assert [tuple(row) for row in conn.execute(
            "SELECT id, owner_id, name, created_at, updated_at FROM vaults ORDER BY id"
        )] == before_vaults
        for table, rows in before.items():
            assert [
                tuple(row)[: len(rows[0])]
                for row in conn.execute(f"SELECT * FROM {table} ORDER BY rowid")
            ] == rows
        assert [tuple(row) for row in conn.execute(
            "SELECT kind, deleted_at, deleted_by_session, purge_after, min_client_revision "
            "FROM vaults ORDER BY id"
        )] == [("folder", None, None, None, 0)]
        assert [tuple(row) for row in conn.execute(
            "SELECT * FROM kick_outbox ORDER BY id"
        )] == [
            tuple("user_root" if value == "user_vault" else value for value in row)
            for row in before_kicks
        ]
        assert dict(conn.execute("SELECT name, seq FROM sqlite_sequence")) == before_sequence
        assert conn.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
        assert conn.execute("PRAGMA foreign_key_check").fetchall() == []
        for kind in ("user_vault", "user_root"):
            conn.execute(
                """INSERT INTO kick_outbox(kind, target_id, created_at, next_attempt_at)
                   VALUES (?, 'user-1:vault-1', ?, ?)""",
                (kind, NOW, NOW),
            )
        assert [row[0] for row in conn.execute(
            "SELECT name FROM sqlite_master WHERE type = 'table' "
            "AND name IN ('placements', 'account_feed_state', 'account_feed_events') "
            "ORDER BY name"
        )] == ["account_feed_events", "account_feed_state", "placements"]


def test_migration_0009_from_schema_8(tmp_path: Path) -> None:
    database = Database(tmp_path / "sync.db")
    preserved_tables = (
        "vaults",
        "nodes",
        "feed_events",
        "vault_feed_state",
        "vault_shares",
        "placements",
        "account_feed_state",
        "account_feed_events",
        "kick_outbox",
    )
    with database.connect() as conn:
        conn.execute(
            "CREATE TABLE schema_version (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)"
        )
        for version, path in Database._migrations():
            if version > 8:
                break
            conn.executescript(f"BEGIN IMMEDIATE;\n{path.read_text(encoding='utf-8')}")
            conn.execute("INSERT INTO schema_version VALUES (?, ?)", (version, NOW))

        _insert_user(conn)
        _insert_session(conn)
        _insert_vault(conn)
        _insert_node(conn, "note-1")
        conn.execute(
            """INSERT INTO vault_shares
               (id, vault_id, user_id, email, role, status, invited_by,
                created_at, updated_at, expires_at)
               VALUES ('share-1', 'vault-1', 'user-1', 'user@example.com',
                       'viewer', 'active', 'user-1', ?, ?, ?)""",
            (NOW, NOW, "2027-12-03T00:00:00Z"),
        )
        conn.execute(
            """INSERT INTO feed_events(vault_id, seq, node_id, kind, at)
               VALUES ('vault-1', 7, 'note-1', 'node.upsert', ?)""",
            (NOW,),
        )
        conn.execute(
            """UPDATE vault_feed_state
               SET sequence = 7, prune_watermark = 2
               WHERE vault_id = 'vault-1'"""
        )
        conn.execute(
            """INSERT INTO placements(user_id, root_id, path, updated_at)
               VALUES ('user-1', 'vault-1', 'Projects', ?)""",
            (NOW,),
        )
        conn.execute(
            """INSERT INTO account_feed_state(user_id, sequence, prune_watermark)
               VALUES ('user-1', 1, 0)"""
        )
        conn.execute(
            """INSERT INTO account_feed_events(user_id, seq, kind, root_id, at)
               VALUES ('user-1', 1, 'root.added', 'vault-1', ?)""",
            (NOW,),
        )
        conn.executemany(
            """INSERT INTO kick_outbox
               (id, kind, target_id, created_at, attempts, next_attempt_at, done_at)
               VALUES (?, ?, ?, ?, ?, ?, ?)""",
            (
                (41, "user_root", "user-1:vault-1", NOW, 2, NOW, None),
                (90, "node", "note-1", NOW, 1, NOW, NOW),
            ),
        )
        conn.execute("DELETE FROM kick_outbox WHERE id = 90")

        columns = {
            table: [row[1] for row in conn.execute(f"PRAGMA table_info({table})")]
            for table in preserved_tables
        }
        before = {
            table: [
                tuple(row)
                for row in conn.execute(
                    f"SELECT {', '.join(columns[table])} FROM {table} ORDER BY rowid"
                )
            ]
            for table in preserved_tables
        }
        before_sequence = dict(conn.execute("SELECT name, seq FROM sqlite_sequence"))

    assert database.migrate() == 10
    with database.connect() as conn:
        for table, rows in before.items():
            assert [
                tuple(row)
                for row in conn.execute(
                    f"SELECT {', '.join(columns[table])} FROM {table} ORDER BY rowid"
                )
            ] == rows
        assert dict(conn.execute("SELECT name, seq FROM sqlite_sequence")) == before_sequence
        assert tuple(conn.execute(
            """SELECT parent_root_id, mount_node_id, trash_batch
               FROM vaults WHERE id = 'vault-1'"""
        ).fetchone()) == (None, None, None)
        assert conn.execute(
            "SELECT mount_root_id FROM nodes WHERE id = 'note-1'"
        ).fetchone()[0] is None
        assert conn.execute(
            "SELECT group_id FROM vault_shares WHERE id = 'share-1'"
        ).fetchone()[0] is None
        assert conn.execute(
            """SELECT nested FROM account_feed_events
               WHERE user_id = 'user-1' AND seq = 1"""
        ).fetchone()[0] == 0
        conn.execute(
            """INSERT INTO feed_events(vault_id, seq, node_id, kind, at)
               VALUES ('vault-1', 8, 'note-1', 'root.mounted', ?)""",
            (NOW,),
        )
        with pytest.raises(sqlite3.IntegrityError):
            conn.execute(
                """INSERT INTO feed_events(vault_id, seq, node_id, kind, at)
                   VALUES ('vault-1', 9, 'note-1', 'root.other', ?)""",
                (NOW,),
            )
        indexes = {
            row[0]
            for row in conn.execute(
                """SELECT name FROM sqlite_master
                   WHERE type = 'index' AND name IN
                       ('vaults_mount', 'vaults_parent', 'vault_shares_group')"""
            )
        }
        assert indexes == {"vaults_mount", "vaults_parent", "vault_shares_group"}
        assert conn.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
        assert conn.execute("PRAGMA foreign_key_check").fetchall() == []


def test_migration_0010_from_schema_9(tmp_path: Path) -> None:
    database = Database(tmp_path / "sync.db")
    accepted_lead, waiting_lead = "accepted", "waiting"
    image, attachment = "image", "attachment"
    ana, ben = "ana@example.com", "ben@example.com"

    def feed_state(conn):
        return {
            table: conn.execute(f"SELECT * FROM {table} ORDER BY rowid").fetchall()
            for table in (
                "vault_feed_state", "feed_events", "account_feed_state",
                "account_feed_events", "vaults", "companions",
            )
        }

    with database.connect() as conn:
        conn.execute(
            "CREATE TABLE schema_version (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)"
        )
        for version, path in Database._migrations():
            if version > 9:
                break
            conn.executescript(f"BEGIN IMMEDIATE;\n{path.read_text(encoding='utf-8')}")
            conn.execute("INSERT INTO schema_version VALUES (?, ?)", (version, NOW))
        _insert_user(conn)
        conn.executemany(
            """INSERT INTO users
               (id, email, display_name, role, status, quota_bytes, created_at, updated_at)
               VALUES (?, ?, ?, 'member', 'active', 1048576, ?, ?)""",
            [("ana", ana, "Ana", NOW, NOW), ("ben", ben, "Ben", NOW, NOW)],
        )
        conn.executemany(
            """INSERT INTO vaults(id, owner_id, name, kind, min_client_revision, created_at, updated_at)
               VALUES (?, ?, ?, ?, 7, ?, ?)""",
            [
                (root, "ben" if root == "foreign" else "user-1", root,
                 "folder" if root == "folder" else "file", NOW, NOW)
                for root in ("note", image, attachment, "direct", "legacy", "foreign", "folder")
            ],
        )
        conn.executemany(
            """INSERT INTO vault_shares
               (id, group_id, vault_id, status, user_id, email, role, invited_by,
                created_at, updated_at, expires_at)
               VALUES (?, ?, ?, ?, ?, ?, 'viewer', 'user-1', ?, ?, '2027-12-03T00:00:00Z')""",
            [
                (*share, NOW, NOW)
                for share in (
                    (accepted_lead, accepted_lead, "note", "active", "ana", ana),
                    ("accepted-image", accepted_lead, image, "active", "ana", ana),
                    (waiting_lead, waiting_lead, "note", "waiting", None, ben),
                    ("waiting-file", waiting_lead, attachment, "waiting", None, ben),
                    ("direct", "direct", "direct", "active", "ana", ana),
                    ("legacy", None, "legacy", "active", "ana", ana),
                    # A shared group id alone cannot establish coverage.
                    ("other-user", accepted_lead, attachment, "active", "ben", ana),
                    ("other-email", waiting_lead, image, "waiting", None, ana),
                    ("other-owner", accepted_lead, "foreign", "active", "ana", ana),
                    ("folder", accepted_lead, "folder", "active", "ana", ana),
                    ("removed", accepted_lead, attachment, "removed", "ana", ana),
                    ("mixed", accepted_lead, attachment, "waiting", None, ana),
                    ("declined", "declined", "note", "declined", "ana", ana),
                    ("declined-file", "declined", image, "declined", "ana", ana),
                )
            ],
        )
        conn.execute("INSERT INTO companions VALUES ('direct', 'note', ?)", (NOW,))
        conn.execute(
            "UPDATE vault_feed_state SET sequence = 7, prune_watermark = 2 WHERE vault_id = 'note'"
        )
        conn.execute("INSERT INTO feed_events VALUES ('note', 7, 'node', 'node.upsert', ?)", (NOW,))
        conn.execute("INSERT INTO account_feed_state VALUES ('ana', 9, 3)")
        conn.execute(
            "INSERT INTO account_feed_events VALUES ('ana', 9, 'root.added', 'note', ?, 1)", (NOW,)
        )
        before_shares = conn.execute("SELECT * FROM vault_shares ORDER BY id").fetchall()
        before_feed_state = feed_state(conn)

    assert database.migrate() == 10
    assert database.migrate() == 10
    with database.connect() as conn:
        coverage = {tuple(row) for row in conn.execute("SELECT * FROM companion_coverage")}
        old_columns = ", ".join(before_shares[0].keys())
        after_shares = conn.execute(f"SELECT {old_columns} FROM vault_shares ORDER BY id").fetchall()
        after_feed_state = feed_state(conn)
        assert coverage == {
            (accepted_lead, "accepted-image", "viewer"), (waiting_lead, "waiting-file", "viewer"),
        }
        assert dict(conn.execute(
            "SELECT id, independent_role FROM vault_shares WHERE id IN ('direct', 'legacy', 'accepted-image')"
        )) == {"direct": "viewer", "legacy": None, "accepted-image": None}
        assert dict(conn.execute("SELECT id, direct_role FROM vault_shares WHERE direct_role IS NOT NULL")) == {
            accepted_lead: "viewer", "direct": "viewer",
        }
        assert dict(conn.execute("SELECT id, legacy_role FROM vault_shares WHERE legacy_role IS NOT NULL")) == {
            s["id"]: s["role"] for s in before_shares if s["status"] == "active" and s["vault_id"] != "folder"
        }
        # Ben already holds attachment under "other-user". Ana has image
        # and a removed attachment. Only these waiting offers may change.
        withdrawn = {waiting_lead, "waiting-file", "other-email", "mixed"}
        for before, after in zip(before_shares, after_shares, strict=True):
            if before["id"] in withdrawn:
                assert after["updated_at"] != before["updated_at"]
                assert dict(after) == {**before, "status": "withdrawn", "updated_at": after["updated_at"]}
            else:
                assert after == before
        assert dict(conn.execute(
            "SELECT id, grant_origin FROM vault_shares WHERE grant_origin IS NOT NULL"
        )) == {
            accepted_lead: "independent",
            "direct": "independent",
            "accepted-image": "companion",
            "waiting-file": "companion",
        }
        with pytest.raises(sqlite3.IntegrityError):
            conn.execute("UPDATE vault_shares SET grant_origin = 'unknown' WHERE id = 'legacy'")
        with pytest.raises(sqlite3.IntegrityError):
            conn.execute("UPDATE vault_shares SET legacy_role = 'owner' WHERE id = 'legacy'")
        with pytest.raises(sqlite3.IntegrityError):
            conn.execute("UPDATE vault_shares SET direct_role = 'owner' WHERE id = 'direct'")
        assert before_feed_state == after_feed_state
        assert conn.execute("PRAGMA foreign_key_check").fetchall() == []
        assert {
            (row["from"], row["table"], row["to"], row["on_delete"])
            for row in conn.execute("PRAGMA foreign_key_list(companion_coverage)")
        } == {
            ("lead_share_id", "vault_shares", "id", "CASCADE"),
            ("companion_share_id", "vault_shares", "id", "CASCADE"),
        }
        assert [
            (row["name"], row["pk"], row["notnull"])
            for row in conn.execute("PRAGMA table_info(companion_coverage)")
        ] == [("lead_share_id", 1, 1), ("companion_share_id", 2, 1), ("role", 0, 1)]
        assert [
            row["name"] for row in conn.execute("PRAGMA index_info(companion_coverage_member)")
        ] == ["companion_share_id", "lead_share_id"]
        conn.execute("DELETE FROM vault_shares WHERE id = ?", (accepted_lead,))
        assert [tuple(row) for row in conn.execute("SELECT * FROM companion_coverage")] == [
            (waiting_lead, "waiting-file", "viewer")
        ]
        conn.execute("DELETE FROM vault_shares WHERE id = 'waiting-file'")
        assert conn.execute("SELECT * FROM companion_coverage").fetchall() == []


def test_shares_constraints_and_vault_cascade(database: Database) -> None:
    with database.connect() as conn:
        _insert_user(conn)
        _insert_vault(conn)

        def insert(share_id, *, user_id="user-1", email="user@example.com",
                   role="editor", status="active", vault_id="vault-1", invited_by="user-1"):
            conn.execute(
                """INSERT INTO vault_shares
                   (id, vault_id, user_id, email, role, status, invited_by,
                    created_at, updated_at, expires_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (share_id, vault_id, user_id, email, role, status, invited_by, NOW, NOW, NOW),
            )

        insert("active")
        with pytest.raises(sqlite3.IntegrityError):
            insert("duplicate-active", email="different@example.com")
        insert("waiting", user_id=None, status="waiting")
        with pytest.raises(sqlite3.IntegrityError):
            insert("duplicate-waiting", status="waiting")
        for status in ("declined", "withdrawn", "expired", "removed", "left"):
            insert(status, status=status)
            insert(status + "-again", status=status)
        for role in ("viewer", "manager"):
            insert(role, role=role, status="removed")
        for invalid in (
            {"role": "owner"}, {"role": "unknown"}, {"status": "unknown"},
            {"user_id": "missing"}, {"vault_id": "missing"}, {"invited_by": "missing"},
        ):
            with pytest.raises(sqlite3.IntegrityError):
                insert("invalid", **{"status": "removed", **invalid})
        conn.execute("DELETE FROM vaults WHERE id = 'vault-1'")
        assert conn.execute("SELECT count(*) FROM vault_shares").fetchone()[0] == 0


def test_incoming_upload_selection_uses_partial_activity_index(tmp_path: Path) -> None:
    database = Database(tmp_path / "sync.db")
    assert database.migrate() == 10

    with database.connect() as connection:
        plan = connection.execute(
            f"""EXPLAIN QUERY PLAN
                SELECT incoming_upload.id
                FROM nodes AS n
                {node_rows.NODE_JOINS}"""
        ).fetchall()

    details = [row[3] for row in plan]
    assert any(
        "SEARCH candidate USING INDEX uploads_incoming_node_activity" in detail
        for detail in details
    ), details
    assert not any("USE TEMP B-TREE FOR ORDER BY" in detail for detail in details)


def test_versions_reject_unknown_kind_and_reason(database: Database) -> None:
    with database.connect() as connection:
        _insert_user(connection)
        _insert_vault(connection)
        _insert_node(connection, "note-1")
        connection.execute(
            "INSERT INTO blobs(sha256, size, created_at) VALUES (?, 1, ?)",
            ("a" * 64, NOW),
        )

    with pytest.raises(sqlite3.IntegrityError), database.connect() as connection:
        connection.execute(
            """INSERT INTO versions
               (id, node_id, created_at, kind, reason, sha256, size)
               VALUES ('bad-kind', 'note-1', ?, 'archive', 'idle', ?, 1)""",
            (NOW, "a" * 64),
        )

    with pytest.raises(sqlite3.IntegrityError), database.connect() as connection:
        connection.execute(
            """INSERT INTO versions
               (id, node_id, created_at, kind, reason, sha256, size)
               VALUES ('bad-reason', 'note-1', ?, 'text', 'before-trash', ?, 1)""",
            (NOW, "a" * 64),
        )


def test_uploads_unique_resume_key(database: Database) -> None:
    with database.connect() as connection:
        _insert_user(connection)
        _insert_session(connection)
        _insert_vault(connection)
        _insert_node(connection, "file-1", name="photo.png", kind="file")
        connection.execute(
            """INSERT INTO uploads
               (id, intent_id, vault_id, node_id, user_id, device_session_id, sha256,
                size, status, version_id, replaced_version_id, created_at,
                last_activity_at)
               VALUES ('upload-1', 'intent-1', 'vault-1', 'file-1', 'user-1', 'session-1',
                       ?, 123, 'committed', 'version-1', 'version-0', ?, ?)""",
            ("b" * 64, NOW, NOW),
        )
        stored = connection.execute(
            """SELECT status, version_id, replaced_version_id
               FROM uploads WHERE id = 'upload-1'"""
        ).fetchone()

    assert tuple(stored) == ("committed", "version-1", "version-0")
    with database.connect() as connection:
        connection.execute(
            """INSERT INTO uploads
               (id, intent_id, vault_id, node_id, user_id, device_session_id, sha256,
                size, created_at, last_activity_at)
               VALUES ('new-intent', 'intent-2', 'vault-1', 'file-1', 'user-1', 'session-1',
                       ?, 123, ?, ?)""",
            ("b" * 64, NOW, NOW),
        )
    with pytest.raises(sqlite3.IntegrityError), database.connect() as connection:
        connection.execute(
            """INSERT INTO uploads
               (id, intent_id, vault_id, node_id, user_id, device_session_id, sha256,
                size, created_at, last_activity_at)
               VALUES ('upload-2', 'intent-1', 'vault-1', 'file-1', 'user-1', 'session-1',
                       ?, 123, ?, ?)""",
            ("b" * 64, NOW, NOW),
        )

    with pytest.raises(sqlite3.IntegrityError), database.connect() as connection:
        connection.execute(
            """INSERT INTO uploads
               (id, intent_id, vault_id, node_id, user_id, device_session_id, sha256,
                size, status, created_at, last_activity_at)
               VALUES ('upload-3', 'intent-3', 'vault-1', 'file-1', 'user-1', 'session-1',
                       ?, 123, 'finished', ?, ?)""",
            ("c" * 64, NOW, NOW),
        )


def test_live_name_key_is_unique_but_trashed_duplicate_is_allowed(
    database: Database,
) -> None:
    with database.connect() as connection:
        _insert_user(connection)
        _insert_vault(connection)
        _insert_node(connection, "folder-1", name="Notes", kind="folder")
        _insert_node(
            connection,
            "note-1",
            parent_id="folder-1",
            name="README.md",
            name_key="readme.md",
        )

    with pytest.raises(sqlite3.IntegrityError), database.connect() as connection:
        _insert_node(
            connection,
            "note-2",
            parent_id="folder-1",
            name="readme.md",
            name_key="readme.md",
        )

    with database.connect() as connection:
        connection.execute(
            "update nodes set deleted_at = ? where id = 'note-1'", (NOW,)
        )
        _insert_node(
            connection,
            "note-2",
            parent_id="folder-1",
            name="readme.md",
            name_key="readme.md",
        )


def test_root_level_name_keys_collide(database: Database) -> None:
    with database.connect() as connection:
        _insert_user(connection)
        _insert_vault(connection)
        _insert_node(connection, "note-1", name="Note.md", name_key="note.md")

    with pytest.raises(sqlite3.IntegrityError), database.connect() as connection:
        _insert_node(connection, "note-2", name="note.md", name_key="note.md")


def test_revoking_session_enqueues_one_kick_only_once(database: Database) -> None:
    with database.connect() as connection:
        _insert_user(connection)
        _insert_session(connection)
        connection.execute(
            "update device_sessions set revoked_at = ? where id = 'session-1'", (NOW,)
        )
        connection.execute(
            "update device_sessions set revoked_at = ? where id = 'session-1'",
            ("2026-12-03T00:01:00Z",),
        )
        rows = connection.execute(
            "select kind, target_id from kick_outbox order by id"
        ).fetchall()

    assert [tuple(row) for row in rows] == [("session", "session-1")]


@pytest.mark.parametrize("status", ["suspended", "deleted"])
def test_disabling_user_enqueues_one_kick(database: Database, status: str) -> None:
    with database.connect() as connection:
        _insert_user(connection)
        connection.execute("update users set status = ? where id = 'user-1'", (status,))
        rows = connection.execute(
            "select kind, target_id from kick_outbox order by id"
        ).fetchall()

    assert [tuple(row) for row in rows] == [("user", "user-1")]


def test_trashing_note_enqueues_one_kick_but_trashing_folder_does_not(
    database: Database,
) -> None:
    with database.connect() as connection:
        _insert_user(connection)
        _insert_vault(connection)
        _insert_node(connection, "note-1")
        _insert_node(connection, "folder-1", name="Folder", kind="folder")
        connection.execute(
            "update nodes set deleted_at = ? where id in ('note-1', 'folder-1')", (NOW,)
        )
        rows = connection.execute(
            "select kind, target_id from kick_outbox order by id"
        ).fetchall()

    assert [tuple(row) for row in rows] == [("node", "note-1")]


def test_version_reason_check_uses_the_pinned_reason_set(database: Database) -> None:
    allowed = ("idle", "interval", "before-restore", "restored", "upload")
    with database.connect() as connection:
        _insert_user(connection)
        _insert_session(connection)
        _insert_vault(connection)
        _insert_node(connection, "note-1")
        connection.execute(
            "insert into blobs(sha256, size, created_at) values (?, ?, ?)",
            ("a" * 64, 1, NOW),
        )
        for index, reason in enumerate(allowed):
            connection.execute(
                """insert into versions
                   (id, node_id, created_at, reason, sha256, size)
                   values (?, 'note-1', ?, ?, ?, 1)""",
                (f"version-{index}", NOW, reason, "a" * 64),
            )

    with pytest.raises(sqlite3.IntegrityError), database.connect() as connection:
        connection.execute(
            """insert into versions
               (id, node_id, created_at, reason, sha256, size)
               values ('bad-version', 'note-1', ?, 'before-trash', ?, 1)""",
            (NOW, "a" * 64),
        )


def test_local_blob_store_round_trip_and_idempotent_put(tmp_path: Path) -> None:
    from knowledge_api.sync.blobs import LocalBlobStore

    root = tmp_path / "blobs"
    store = LocalBlobStore(root)
    data = b"content-addressed data"

    digest = store.put(data)

    assert digest == "84d143ce15c8ddf145faff60352e763a5560b88370d5d50911f9d03314398ee8"
    assert store.put(data) == digest
    assert store.get(digest) == data
    path = root / digest[:2] / digest[2:4] / digest
    assert path.read_bytes() == data
    assert list(path.parent.iterdir()) == [path]


def test_local_blob_store_rejects_tampered_content(tmp_path: Path) -> None:
    from knowledge_api.sync.blobs import BlobCorrupt, LocalBlobStore

    root = tmp_path / "blobs"
    store = LocalBlobStore(root)
    digest = store.put(b"original")
    path = root / digest[:2] / digest[2:4] / digest
    path.write_bytes(b"tampered")

    with pytest.raises(BlobCorrupt):
        store.get(digest)


def test_local_blob_store_delete(tmp_path: Path) -> None:
    from knowledge_api.sync.blobs import LocalBlobStore

    store = LocalBlobStore(tmp_path / "blobs")
    digest = store.put(b"temporary")

    store.delete(digest)

    with pytest.raises(FileNotFoundError):
        store.get(digest)


def _insert_user(connection: sqlite3.Connection) -> None:
    connection.execute(
        """insert into users
           (id, display_name, role, status, quota_bytes, created_at, updated_at)
           values ('user-1', 'User One', 'member', 'active', 1048576, ?, ?)""",
        (NOW, NOW),
    )


def _insert_session(connection: sqlite3.Connection) -> None:
    connection.execute(
        """insert into device_sessions
           (id, user_id, name, platform, created_at, last_seen_at, expires_at)
           values ('session-1', 'user-1', 'Phone', 'android', ?, ?, ?)""",
        (NOW, NOW, "2027-12-03T00:00:00Z"),
    )


def _insert_vault(connection: sqlite3.Connection) -> None:
    connection.execute(
        """insert into vaults(id, owner_id, name, created_at, updated_at)
           values ('vault-1', 'user-1', 'Vault', ?, ?)""",
        (NOW, NOW),
    )


def _insert_node(
    connection: sqlite3.Connection,
    node_id: str,
    *,
    parent_id: str | None = None,
    name: str = "Note.md",
    name_key: str | None = None,
    kind: str = "note",
) -> None:
    connection.execute(
        """insert into nodes
           (id, vault_id, parent_id, name, name_key, kind, created_at, updated_at)
           values (?, 'vault-1', ?, ?, ?, ?, ?, ?)""",
        (node_id, parent_id, name, name_key or name.casefold(), kind, NOW, NOW),
    )
