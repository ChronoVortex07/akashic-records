from __future__ import annotations

import hashlib
import os
import threading
from collections.abc import Callable
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import timedelta
from pathlib import Path

import pytest

from pycrdt import Doc, Text

from knowledge_api.audit import AuditLog
from knowledge_api.clock import format_utc
from knowledge_api.config import Settings
from knowledge_api.db import Database
from knowledge_api.sync import quota
from knowledge_api.sync.blobs import BlobStore, LocalBlobStore
from knowledge_api.sync.documents import DocumentService, Editor
from knowledge_api.sync.feed_store import write_event
from knowledge_api.sync.files import FileService
from knowledge_api.sync.maintenance import run_maintenance
from knowledge_api.sync.staging import StagingStore
from knowledge_api.sync.tree import TreeService
from tests.conftest import FakeClock
from tests.test_sync_split import split_case, sync_case, X, SUB, N, N2


OWNER_ID = "01" * 16
VAULT_ID = "10" * 16
NOTE_ID = "30" * 16
SECOND_NOTE_ID = "31" * 16
FILE_ID = "32" * 16
SECOND_FILE_ID = "33" * 16
SESSION_ID = "40" * 16


@pytest.mark.parametrize("mode", ["root", "batch", "empty"])
def test_purging_a_trashed_parent_root_purges_its_nested_roots(split_case, mode):
    c = split_case
    assert c.split(node=SUB, new=N2, intent="ea" * 16).status_code == 200
    assert c.split().status_code == 200
    if mode == "root":
        c.app.root_service.trash_root(c.base.owner_id, c.session, VAULT_ID)
    else:
        assert c.op("delete", X).status == "ok"
    if mode == "empty":
        c.app.tree_service.empty_trash(c.base.owner_id, c.session, VAULT_ID)
    else:
        c.app.clock.advance(timedelta(days=31).total_seconds())
        report = run_maintenance(c.app.database, c.app.documents._blobs, c.app.clock)
        assert report.roots_purged == (3 if mode == "root" else 2)
    assert c.rows("SELECT id FROM vaults WHERE id IN (?, ?)", (N, N2)) == []
    assert c.rows("SELECT count(*) FROM vaults WHERE id = ?", (VAULT_ID,)) == [(0 if mode == "root" else 1,)]
    assert c.rows("SELECT used_bytes FROM users WHERE id = ?", (c.base.owner_id,)) == [(0,)]
    assert c.rows("PRAGMA foreign_key_check") == []


def client_doc(text: str) -> bytes:
    doc = Doc()
    content = doc.get("content", type=Text)
    content += text
    return bytes(doc.get_update())


def extend(state: bytes, suffix: str) -> bytes:
    doc = Doc()
    doc.apply_update(state)
    content = doc.get("content", type=Text)
    content += suffix
    return bytes(doc.get_update())


@dataclass
class NullNotifier:
    def publish(self, vault_id: str, seq: int) -> None:
        pass


@dataclass
class OrderingBlobStore:
    database: Database
    delegate: LocalBlobStore
    deleted: list[str] = field(default_factory=list)

    def older_than(self, cutoff: float) -> list[str]:
        return self.delegate.older_than(cutoff)

    def mtime(self, sha256: str) -> float:
        return self.delegate.mtime(sha256)

    def put(self, data: bytes) -> str:
        return self.delegate.put(data)

    def get(self, sha256: str) -> bytes:
        return self.delegate.get(sha256)

    def delete(self, sha256: str) -> None:
        with self.database.connect() as conn:
            blob_exists = conn.execute(
                "SELECT 1 FROM blobs WHERE sha256 = ?", (sha256,)
            ).fetchone()
            version_exists = conn.execute(
                "SELECT 1 FROM versions WHERE sha256 = ?", (sha256,)
            ).fetchone()
        assert blob_exists is not None
        assert version_exists is None
        self.delegate.delete(sha256)
        self.deleted.append(sha256)


@dataclass
class InterleavingBlobStore:
    delegate: LocalBlobStore
    start_snapshot: Callable[[], None] | None = None
    snapshot_started: threading.Event = field(default_factory=threading.Event)
    snapshot_thread: threading.Thread | None = None
    snapshot_errors: list[BaseException] = field(default_factory=list)
    snapshot_waited_for_gc: bool = False

    def older_than(self, cutoff: float) -> list[str]:
        return self.delegate.older_than(cutoff)

    def mtime(self, sha256: str) -> float:
        return self.delegate.mtime(sha256)

    def put(self, data: bytes) -> str:
        return self.delegate.put(data)

    def get(self, sha256: str) -> bytes:
        return self.delegate.get(sha256)

    def delete(self, sha256: str) -> None:
        assert self.start_snapshot is not None

        def run_snapshot() -> None:
            self.snapshot_started.set()
            try:
                assert self.start_snapshot is not None
                self.start_snapshot()
            except BaseException as exc:
                self.snapshot_errors.append(exc)

        self.snapshot_thread = threading.Thread(target=run_snapshot)
        self.snapshot_thread.start()
        assert self.snapshot_started.wait(timeout=1)
        self.snapshot_thread.join(timeout=0.25)
        self.snapshot_waited_for_gc = self.snapshot_thread.is_alive()
        self.delegate.delete(sha256)

    def wait_for_snapshot(self) -> None:
        assert self.snapshot_thread is not None
        self.snapshot_thread.join(timeout=5)
        assert not self.snapshot_thread.is_alive()
        assert self.snapshot_errors == []


@dataclass
class FailingOnceBlobStore:
    delegate: LocalBlobStore
    delete_calls: list[str] = field(default_factory=list)

    def older_than(self, cutoff: float) -> list[str]:
        return self.delegate.older_than(cutoff)

    def mtime(self, sha256: str) -> float:
        return self.delegate.mtime(sha256)

    def put(self, data: bytes) -> str:
        return self.delegate.put(data)

    def get(self, sha256: str) -> bytes:
        return self.delegate.get(sha256)

    def delete(self, sha256: str) -> None:
        self.delete_calls.append(sha256)
        if len(self.delete_calls) == 1:
            raise OSError("simulated unlink failure")
        self.delegate.delete(sha256)


def _setup_account(database: Database, clock: FakeClock) -> None:
    now = format_utc(clock.now())
    with database.connect() as conn:
        conn.execute(
            """INSERT INTO users
               (id, email, display_name, role, status, plan, quota_bytes,
                used_bytes, created_at, updated_at)
               VALUES (?, 'owner@example.com', 'Owner', 'owner', 'active',
                       'default', 4096, 0, ?, ?)""",
            (OWNER_ID, now, now),
        )
        conn.execute(
            """INSERT INTO vaults(id, owner_id, name, created_at, updated_at)
               VALUES (?, ?, 'Personal', ?, ?)""",
            (VAULT_ID, OWNER_ID, now, now),
        )


def _insert_note(
    database: Database,
    clock: FakeClock,
    node_id: str,
    *,
    deleted_at: str | None = None,
    purge_after: str | None = None,
) -> None:
    now = format_utc(clock.now())
    with database.connect() as conn:
        conn.execute(
            """INSERT INTO nodes
               (id, vault_id, name, name_key, kind, created_at, updated_at,
                deleted_at, purge_after)
               VALUES (?, ?, ?, ?, 'note', ?, ?, ?, ?)""",
            (
                node_id,
                VAULT_ID,
                f"{node_id}.md",
                f"{node_id}.md",
                now,
                now,
                deleted_at,
                purge_after,
            ),
        )
        conn.execute(
            """INSERT INTO documents(node_id, state, updated_at)
               VALUES (?, ?, ?)""",
            (node_id, bytes(Doc().get_update()), now),
        )


def _insert_file(
    database: Database,
    clock: FakeClock,
    node_id: str,
    *,
    deleted_at: str | None = None,
    purge_after: str | None = None,
) -> None:
    now = format_utc(clock.now())
    with database.connect() as conn:
        conn.execute(
            """INSERT INTO nodes
               (id, vault_id, name, name_key, kind, created_at, updated_at,
                deleted_at, purge_after)
               VALUES (?, ?, ?, ?, 'file', ?, ?, ?, ?)""",
            (
                node_id,
                VAULT_ID,
                f"{node_id}.bin",
                f"{node_id}.bin",
                now,
                now,
                deleted_at,
                purge_after,
            ),
        )


def _insert_blob(
    database: Database,
    blobs: BlobStore,
    clock: FakeClock,
    data: bytes,
) -> str:
    sha256 = blobs.put(data)
    with database.connect() as conn:
        conn.execute(
            """INSERT OR IGNORE INTO blobs(sha256, size, created_at)
               VALUES (?, ?, ?)""",
            (sha256, len(data), format_utc(clock.now())),
        )
    return sha256


def _insert_version(
    database: Database,
    version_id: str,
    node_id: str,
    created_at: str,
    sha256: str,
    size: int,
    *,
    kind: str = "text",
) -> None:
    with database.connect() as conn:
        conn.execute(
            """INSERT INTO versions
               (id, node_id, created_at, kind, reason, sha256, size)
               VALUES (?, ?, ?, ?, ?, ?, ?)""",
            (
                version_id,
                node_id,
                created_at,
                kind,
                "upload" if kind == "file" else "idle",
                sha256,
                size,
            ),
        )


def _insert_thumbnail(
    database: Database,
    node_id: str,
    content_sha256: str,
    sha256: str,
    size: int,
    created_at: str,
) -> None:
    with database.connect() as conn:
        conn.execute(
            """INSERT INTO thumbnails
               (node_id, content_sha256, sha256, size, created_at)
               VALUES (?, ?, ?, ?, ?)""",
            (node_id, content_sha256, sha256, size, created_at),
        )


def _file_service(
    database: Database,
    blobs: LocalBlobStore,
    staging: StagingStore,
    clock: FakeClock,
    settings: Settings,
) -> FileService:
    return FileService(
        database,
        blobs,
        staging,
        clock,
        NullNotifier(),
        AuditLog(database, clock),
        settings,
    )


def test_idle_snapshot_runs_at_120_seconds_but_not_119(
    database: Database,
    tmp_path: Path,
    clock: FakeClock,
) -> None:
    _setup_account(database, clock)
    _insert_note(database, clock, NOTE_ID)
    blobs = LocalBlobStore(tmp_path / "blobs")
    docs = DocumentService(database, blobs, clock, NullNotifier())
    editor = Editor(OWNER_ID, SESSION_ID)
    first = client_doc("one")
    docs.store(NOTE_ID, first, [editor])
    clock.advance(1)
    docs.store(NOTE_ID, extend(first, " two"), [editor])

    clock.advance(119)
    before_boundary = run_maintenance(database, blobs, clock)
    with database.connect() as conn:
        reasons = [row[0] for row in conn.execute("SELECT reason FROM versions")]
    assert before_boundary.idle_snapshots == 0
    assert reasons == ["interval"]

    clock.advance(1)
    at_boundary = run_maintenance(database, blobs, clock)

    with database.connect() as conn:
        reasons = [
            row[0]
            for row in conn.execute(
                "SELECT reason FROM versions ORDER BY created_at, id"
            )
        ]
    assert at_boundary.idle_snapshots == 1
    assert reasons == ["interval", "idle"]
    assert docs.version_text(OWNER_ID, NOTE_ID, docs.list_versions(OWNER_ID, NOTE_ID)[0].id) == "one two"


def test_thinning_keeps_all_30_days_one_per_utc_day_then_none_after_365(
    database: Database,
    tmp_path: Path,
    clock: FakeClock,
) -> None:
    _setup_account(database, clock)
    _insert_note(database, clock, NOTE_ID)
    blobs = LocalBlobStore(tmp_path / "blobs")
    sha256 = _insert_blob(database, blobs, clock, b"snapshot")
    now = clock.now()
    versions = [
        ("recent-early", now - timedelta(days=29, hours=2)),
        ("recent-late", now - timedelta(days=29, hours=1)),
        ("daily-old", now - timedelta(days=31, hours=2)),
        ("daily-new", now - timedelta(days=31, hours=1)),
        ("daily-other", now - timedelta(days=33)),
        ("exactly-365", now - timedelta(days=365)),
        ("expired", now - timedelta(days=365, seconds=1)),
    ]
    for version_id, created_at in versions:
        _insert_version(
            database,
            version_id,
            NOTE_ID,
            format_utc(created_at),
            sha256,
            len(b"snapshot"),
        )

    report = run_maintenance(database, blobs, clock)

    with database.connect() as conn:
        kept = {
            row[0]
            for row in conn.execute("SELECT id FROM versions ORDER BY created_at")
        }
    assert report.versions_deleted == 2
    assert kept == {
        "recent-early",
        "recent-late",
        "daily-new",
        "daily-other",
        "exactly-365",
    }


def test_retention_recomputes_usage_before_its_transaction_commits(database, tmp_path, clock, monkeypatch):
    _setup_account(database, clock)
    _insert_note(database, clock, NOTE_ID)
    blobs = LocalBlobStore(tmp_path / "blobs")
    sha = _insert_blob(database, blobs, clock, b"expired")
    _insert_version(database, "expired", NOTE_ID, format_utc(clock.now() - timedelta(days=366)), sha, 7)
    with database.connect() as conn:
        quota.recompute(conn, OWNER_ID)
    connect = database.connect

    @contextmanager
    def checked_connect():
        with connect() as conn:
            yield conn
        with connect() as conn:
            if conn.execute("SELECT 1 FROM versions WHERE id = 'expired'").fetchone() is None:
                stored = conn.execute("SELECT used_bytes FROM users WHERE id = ?", (OWNER_ID,)).fetchone()[0]
                assert stored == quota.recompute(conn, OWNER_ID)

    monkeypatch.setattr(database, "connect", checked_connect)
    run_maintenance(database, blobs, clock)


def test_file_versions_survive_thinning_and_365_day_cutoff(
    database: Database,
    tmp_path: Path,
    clock: FakeClock,
) -> None:
    _setup_account(database, clock)
    _insert_file(database, clock, FILE_ID)
    blobs = LocalBlobStore(tmp_path / "blobs")
    sha256 = _insert_blob(database, blobs, clock, b"attachment")
    now = clock.now()
    versions = [
        ("file-daily-old", now - timedelta(days=31, hours=2)),
        ("file-daily-new", now - timedelta(days=31, hours=1)),
        ("file-ancient", now - timedelta(days=365, seconds=1)),
    ]
    for version_id, created_at in versions:
        _insert_version(
            database,
            version_id,
            FILE_ID,
            format_utc(created_at),
            sha256,
            len(b"attachment"),
            kind="file",
        )

    report = run_maintenance(database, blobs, clock)

    with database.connect() as conn:
        kept = {
            row[0]
            for row in conn.execute(
                "SELECT id FROM versions WHERE node_id = ?", (FILE_ID,)
            )
        }
    assert report.versions_deleted == 0
    assert kept == {version_id for version_id, _ in versions}


def test_emptying_the_trash_recomputes_usage(
    database: Database,
    tmp_path: Path,
    clock: FakeClock,
) -> None:
    _setup_account(database, clock)
    _insert_file(
        database,
        clock,
        FILE_ID,
        deleted_at=format_utc(clock.now()),
        purge_after=format_utc(clock.now() + timedelta(days=30)),
    )
    blobs = LocalBlobStore(tmp_path / "blobs")
    sha256 = _insert_blob(database, blobs, clock, b"trashed")
    _insert_version(
        database,
        "trashed-file-version",
        FILE_ID,
        format_utc(clock.now()),
        sha256,
        len(b"trashed"),
        kind="file",
    )
    with database.connect() as conn:
        quota.recompute(conn, OWNER_ID)
        assert conn.execute(
            "SELECT used_bytes FROM users WHERE id = ?", (OWNER_ID,)
        ).fetchone()[0] == len(b"trashed")

    tree = TreeService(
        database,
        AuditLog(database, clock),
        clock,
        NullNotifier(),
    )
    assert tree.empty_trash(OWNER_ID, SESSION_ID, VAULT_ID) == 1

    with database.connect() as conn:
        assert conn.execute(
            "SELECT used_bytes FROM users WHERE id = ?", (OWNER_ID,)
        ).fetchone()[0] == 0


def test_purged_file_drops_versions_and_unreferenced_blobs_and_recomputes_quota(
    database: Database,
    tmp_path: Path,
    clock: FakeClock,
) -> None:
    _setup_account(database, clock)
    _insert_file(
        database,
        clock,
        FILE_ID,
        deleted_at=format_utc(clock.now() - timedelta(days=30)),
        purge_after=format_utc(clock.now()),
    )
    blobs = LocalBlobStore(tmp_path / "blobs")
    sha256 = _insert_blob(database, blobs, clock, b"purged file")
    _insert_version(
        database,
        "purged-file-version",
        FILE_ID,
        format_utc(clock.now() - timedelta(days=400)),
        sha256,
        len(b"purged file"),
        kind="file",
    )
    with database.connect() as conn:
        quota.recompute(conn, OWNER_ID)

    report = run_maintenance(database, blobs, clock)

    with database.connect() as conn:
        assert conn.execute(
            "SELECT 1 FROM nodes WHERE id = ?", (FILE_ID,)
        ).fetchone() is None
        assert conn.execute(
            "SELECT 1 FROM versions WHERE node_id = ?", (FILE_ID,)
        ).fetchone() is None
        assert conn.execute(
            "SELECT 1 FROM blobs WHERE sha256 = ?", (sha256,)
        ).fetchone() is None
        assert conn.execute(
            "SELECT used_bytes FROM users WHERE id = ?", (OWNER_ID,)
        ).fetchone()[0] == 0
    assert report.versions_deleted == 0
    assert report.nodes_purged == 1
    assert report.blobs_deleted == 1
    assert report.owners_recomputed == 1


def test_blob_referenced_only_by_a_thumbnail_survives_gc(
    database: Database,
    tmp_path: Path,
    clock: FakeClock,
) -> None:
    _setup_account(database, clock)
    _insert_file(database, clock, FILE_ID)
    store = OrderingBlobStore(database, LocalBlobStore(tmp_path / "blobs"))
    file_sha256 = _insert_blob(database, store, clock, b"file content")
    thumbnail = b"\xff\xd8\xffthumbnail"
    thumbnail_sha256 = _insert_blob(database, store, clock, thumbnail)
    created_at = format_utc(clock.now())
    _insert_version(
        database,
        "thumbnail-version",
        FILE_ID,
        created_at,
        file_sha256,
        len(b"file content"),
        kind="file",
    )
    _insert_thumbnail(
        database,
        FILE_ID,
        file_sha256,
        thumbnail_sha256,
        len(thumbnail),
        created_at,
    )

    report = run_maintenance(database, store, clock)

    assert report.blobs_deleted == 0
    assert store.deleted == []
    assert store.get(thumbnail_sha256) == thumbnail
    with database.connect() as conn:
        assert conn.execute(
            "SELECT 1 FROM blobs WHERE sha256 = ?", (thumbnail_sha256,)
        ).fetchone() is not None


def test_thumbnail_deleted_with_its_version(
    database: Database,
    tmp_path: Path,
    clock: FakeClock,
) -> None:
    _setup_account(database, clock)
    _insert_file(
        database,
        clock,
        FILE_ID,
        deleted_at=format_utc(clock.now() - timedelta(days=30)),
        purge_after=format_utc(clock.now()),
    )
    blobs = LocalBlobStore(tmp_path / "blobs")
    file_sha256 = _insert_blob(database, blobs, clock, b"purged file")
    thumbnail = b"\xff\xd8\xffpurged thumbnail"
    thumbnail_sha256 = _insert_blob(database, blobs, clock, thumbnail)
    created_at = format_utc(clock.now())
    _insert_version(
        database,
        "purged-thumbnail-version",
        FILE_ID,
        created_at,
        file_sha256,
        len(b"purged file"),
        kind="file",
    )
    _insert_thumbnail(
        database,
        FILE_ID,
        file_sha256,
        thumbnail_sha256,
        len(thumbnail),
        created_at,
    )

    report = run_maintenance(database, blobs, clock)

    with database.connect() as conn:
        assert conn.execute("SELECT count(*) FROM thumbnails").fetchone()[0] == 0
        assert conn.execute(
            "SELECT 1 FROM blobs WHERE sha256 IN (?, ?)",
            (file_sha256, thumbnail_sha256),
        ).fetchone() is None
        assert conn.execute(
            "SELECT used_bytes FROM users WHERE id = ?", (OWNER_ID,)
        ).fetchone()[0] == 0
    assert report.nodes_purged == 1
    assert report.blobs_deleted == 2


def test_physical_orphan_discovery_treats_thumbnail_reference_as_live(
    database: Database,
    tmp_path: Path,
    clock: FakeClock,
) -> None:
    _setup_account(database, clock)
    _insert_file(database, clock, FILE_ID)
    blobs = LocalBlobStore(tmp_path / "blobs")
    file_sha256 = _insert_blob(database, blobs, clock, b"file content")
    thumbnail = b"\xff\xd8\xffphysical orphan"
    thumbnail_sha256 = _insert_blob(database, blobs, clock, thumbnail)
    created_at = format_utc(clock.now())
    _insert_version(
        database,
        "physical-thumbnail-version",
        FILE_ID,
        created_at,
        file_sha256,
        len(b"file content"),
        kind="file",
    )
    _insert_thumbnail(
        database,
        FILE_ID,
        file_sha256,
        thumbnail_sha256,
        len(thumbnail),
        created_at,
    )
    # Simulate a process crash between storing a thumbnail reference and its
    # blob metadata. Physical orphan discovery must still honor the reference.
    with database.connect() as conn:
        conn.execute("PRAGMA foreign_keys=OFF")
        conn.execute("DELETE FROM blobs WHERE sha256 = ?", (thumbnail_sha256,))
    old = (clock.now() - timedelta(hours=2)).timestamp()
    os.utime(blobs._path(thumbnail_sha256), (old, old))

    report = run_maintenance(database, blobs, clock)

    assert report.blobs_deleted == 0
    assert blobs.get(thumbnail_sha256) == thumbnail


def test_expired_upload_deletes_staging_and_releases_reservation(
    database: Database,
    tmp_path: Path,
    clock: FakeClock,
    settings: Settings,
) -> None:
    _setup_account(database, clock)
    _insert_file(database, clock, FILE_ID)
    blobs = LocalBlobStore(tmp_path / "blobs")
    staging = StagingStore(tmp_path / "staging")
    files = _file_service(database, blobs, staging, clock, settings)
    data = b"abandoned"
    upload = files.start_upload(
        OWNER_ID,
        SESSION_ID,
        VAULT_ID,
        FILE_ID,
        hashlib.sha256(data).hexdigest(),
        len(data),
        None, "aa" * 16,
    )
    assert upload.upload_id is not None
    clock.advance(24 * 60 * 60 + 1)

    report = run_maintenance(database, blobs, clock, files=files)

    with database.connect() as conn:
        assert conn.execute("SELECT count(*) FROM uploads").fetchone()[0] == 0
        assert conn.execute(
            "SELECT used_bytes FROM users WHERE id = ?", (OWNER_ID,)
        ).fetchone()[0] == 0
    assert staging.ids() == set()
    assert report.uploads_expired == 1


def test_unreferenced_thumbnail_rows_and_blobs_are_collected(
    database: Database,
    tmp_path: Path,
    clock: FakeClock,
    settings: Settings,
) -> None:
    _setup_account(database, clock)
    _insert_file(database, clock, FILE_ID)
    _insert_file(database, clock, SECOND_FILE_ID)
    blobs = LocalBlobStore(tmp_path / "blobs")
    staging = StagingStore(tmp_path / "staging")
    files = _file_service(database, blobs, staging, clock, settings)
    cancelled_data = b"cancelled upload"
    expired_data = b"expired upload"
    cancelled = files.start_upload(
        OWNER_ID,
        SESSION_ID,
        VAULT_ID,
        FILE_ID,
        hashlib.sha256(cancelled_data).hexdigest(),
        len(cancelled_data),
        None,
        "aa" * 16,
    )
    expired = files.start_upload(
        OWNER_ID,
        SESSION_ID,
        VAULT_ID,
        SECOND_FILE_ID,
        hashlib.sha256(expired_data).hexdigest(),
        len(expired_data),
        None,
        "bb" * 16,
    )
    cancelled_thumbnail = b"\xff\xd8\xffcancelled"
    expired_thumbnail = b"\xff\xd8\xffexpired"
    assert files.put_content_thumbnail(
        OWNER_ID,
        SESSION_ID,
        FILE_ID,
        hashlib.sha256(cancelled_data).hexdigest(),
        cancelled_thumbnail,
        "image/jpeg",
    )
    assert files.put_content_thumbnail(
        OWNER_ID,
        SESSION_ID,
        SECOND_FILE_ID,
        hashlib.sha256(expired_data).hexdigest(),
        expired_thumbnail,
        "image/jpeg",
    )

    assert cancelled.upload_id is not None
    assert expired.upload_id is not None
    files.cancel_upload(OWNER_ID, SESSION_ID, cancelled.upload_id)
    clock.advance(24 * 60 * 60 + 1)
    with database.connect() as conn:
        assert conn.execute("SELECT count(*) FROM thumbnails").fetchone()[0] == 2

    report = run_maintenance(database, blobs, clock, files=files)

    thumbnail_sha256s = (
        hashlib.sha256(cancelled_thumbnail).hexdigest(),
        hashlib.sha256(expired_thumbnail).hexdigest(),
    )
    with database.connect() as conn:
        assert conn.execute("SELECT count(*) FROM thumbnails").fetchone()[0] == 0
        assert conn.execute(
            "SELECT count(*) FROM blobs WHERE sha256 IN (?, ?)",
            thumbnail_sha256s,
        ).fetchone()[0] == 0
    assert all(not blobs._path(sha256).exists() for sha256 in thumbnail_sha256s)
    assert report.uploads_expired == 1
    assert report.blobs_deleted == 2


def test_orphan_staging_files_are_deleted(
    database: Database,
    tmp_path: Path,
    clock: FakeClock,
    settings: Settings,
) -> None:
    _setup_account(database, clock)
    blobs = LocalBlobStore(tmp_path / "blobs")
    staging = StagingStore(tmp_path / "staging")
    files = _file_service(database, blobs, staging, clock, settings)
    orphan_id = "ab" * 16
    staging.create(orphan_id, 3)
    with database.connect() as conn:
        conn.execute(
            "UPDATE users SET used_bytes = 123 WHERE id = ?", (OWNER_ID,)
        )

    report = run_maintenance(database, blobs, clock, files=files)

    with database.connect() as conn:
        used_bytes = conn.execute(
            "SELECT used_bytes FROM users WHERE id = ?", (OWNER_ID,)
        ).fetchone()[0]
    assert staging.ids() == set()
    assert report.staging_orphans_deleted == 1
    assert report.owners_recomputed == 1
    assert used_bytes == 0


def test_orphan_cleanup_locks_candidate_before_rechecking_upload_row(
    database: Database,
    tmp_path: Path,
    clock: FakeClock,
    settings: Settings,
    monkeypatch,
) -> None:
    _setup_account(database, clock)
    _insert_file(database, clock, FILE_ID)
    blobs = LocalBlobStore(tmp_path / "blobs")
    staging = StagingStore(tmp_path / "staging")
    files = _file_service(database, blobs, staging, clock, settings)
    staging_id = "cd" * 16
    staging.create(staging_id, 3)
    candidates_taken = threading.Event()
    original_ids = staging.ids

    def signaling_ids() -> set[str]:
        ids = original_ids()
        candidates_taken.set()
        return ids

    monkeypatch.setattr(staging, "ids", signaling_ids)
    results: list[int] = []
    cleanup = threading.Thread(
        target=lambda: results.append(files.delete_orphan_staging())
    )

    with files._locks.hold(staging_id):
        cleanup.start()
        assert candidates_taken.wait(timeout=1)
        cleanup.join(timeout=0.25)
        assert cleanup.is_alive()
        now = format_utc(clock.now())
        with database.connect() as conn:
            conn.execute(
                """INSERT INTO uploads
                   (id, intent_id, vault_id, node_id, user_id, device_session_id,
                    sha256, size, created_at, last_activity_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (
                    staging_id,
                    staging_id,
                    VAULT_ID,
                    FILE_ID,
                    OWNER_ID,
                    SESSION_ID,
                    "00" * 32,
                    3,
                    now,
                    now,
                ),
            )

    cleanup.join(timeout=5)
    assert not cleanup.is_alive()
    assert results == [0]
    assert staging.path(staging_id).is_file()


def test_blob_gc_never_removes_a_blob_adopted_by_a_concurrent_commit(
    database: Database,
    tmp_path: Path,
    clock: FakeClock,
    settings: Settings,
    monkeypatch,
) -> None:
    _setup_account(database, clock)
    _insert_file(database, clock, FILE_ID)
    blobs = LocalBlobStore(tmp_path / "blobs")
    staging = StagingStore(tmp_path / "staging")
    files = _file_service(database, blobs, staging, clock, settings)
    data = b"adopt me"
    sha256 = _insert_blob(database, blobs, clock, data)
    upload = files.start_upload(
        OWNER_ID,
        SESSION_ID,
        VAULT_ID,
        FILE_ID,
        sha256,
        len(data),
        None, "aa" * 16,
    )
    assert upload.upload_id is not None
    files.put_piece(
        OWNER_ID,
        SESSION_ID,
        upload.upload_id,
        0,
        data,
        sha256,
    )

    original_connect = database.connect
    connection_count = 0
    committed_versions: list[str] = []

    @contextmanager
    def interleaving_connect():
        nonlocal connection_count
        connection_count += 1
        this_connection = connection_count
        with original_connect() as conn:
            yield conn
        if this_connection == 4:
            result = files.commit_upload(
                OWNER_ID, SESSION_ID, upload.upload_id
            )
            committed_versions.append(result.version_id)

    monkeypatch.setattr(database, "connect", interleaving_connect)

    report = run_maintenance(database, blobs, clock)

    assert len(committed_versions) == 1
    assert report.blobs_deleted == 0
    assert blobs.get(sha256) == data
    with original_connect() as conn:
        assert conn.execute(
            "SELECT 1 FROM blobs WHERE sha256 = ?", (sha256,)
        ).fetchone() is not None
        assert conn.execute(
            "SELECT id FROM versions WHERE sha256 = ?", (sha256,)
        ).fetchone()[0] == committed_versions[0]


def test_trash_purge_cascades_and_gc_deletes_only_unreferenced_blobs(
    database: Database,
    tmp_path: Path,
    clock: FakeClock,
) -> None:
    _setup_account(database, clock)
    purge_after = format_utc(clock.now())
    _insert_note(
        database,
        clock,
        NOTE_ID,
        deleted_at=format_utc(clock.now() - timedelta(days=30)),
        purge_after=purge_after,
    )
    _insert_note(database, clock, SECOND_NOTE_ID)
    store = OrderingBlobStore(database, LocalBlobStore(tmp_path / "blobs"))
    shared = _insert_blob(database, store, clock, b"shared")
    unique = _insert_blob(database, store, clock, b"unique")
    created_at = format_utc(clock.now())
    _insert_version(database, "trashed-shared", NOTE_ID, created_at, shared, 6)
    _insert_version(database, "trashed-unique", NOTE_ID, created_at, unique, 6)
    _insert_version(database, "live-shared", SECOND_NOTE_ID, created_at, shared, 6)

    report = run_maintenance(database, store, clock)

    with database.connect() as conn:
        assert conn.execute(
            "SELECT 1 FROM nodes WHERE id = ?", (NOTE_ID,)
        ).fetchone() is None
        assert conn.execute(
            "SELECT 1 FROM documents WHERE node_id = ?", (NOTE_ID,)
        ).fetchone() is None
        assert conn.execute(
            "SELECT count(*) FROM versions WHERE node_id = ?", (NOTE_ID,)
        ).fetchone()[0] == 0
        assert conn.execute(
            "SELECT 1 FROM blobs WHERE sha256 = ?", (unique,)
        ).fetchone() is None
        assert conn.execute(
            "SELECT 1 FROM blobs WHERE sha256 = ?", (shared,)
        ).fetchone() is not None
    assert report.nodes_purged == 1
    assert report.blobs_deleted == 1
    assert store.deleted == [unique]
    assert store.get(shared) == b"shared"


def test_unreferenced_blob_is_garbage_collected_while_its_row_is_tracked(
    database: Database,
    tmp_path: Path,
    clock: FakeClock,
) -> None:
    _setup_account(database, clock)
    store = OrderingBlobStore(database, LocalBlobStore(tmp_path / "blobs"))
    sha256 = _insert_blob(database, store, clock, b"orphan")

    report = run_maintenance(database, store, clock)

    assert report.blobs_deleted == 1
    assert store.deleted == [sha256]


def test_snapshot_waits_for_gc_and_recreates_same_hash_bytes(
    database: Database,
    tmp_path: Path,
    clock: FakeClock,
) -> None:
    _setup_account(database, clock)
    _insert_note(database, clock, NOTE_ID)
    store = InterleavingBlobStore(LocalBlobStore(tmp_path / "blobs"))
    sha256 = _insert_blob(database, store, clock, b"same text")
    docs = DocumentService(database, store, clock, NullNotifier())
    store.start_snapshot = lambda: docs.store(
        NOTE_ID,
        client_doc("same text"),
        [Editor(OWNER_ID, SESSION_ID)],
    )

    report = run_maintenance(database, store, clock)
    store.wait_for_snapshot()

    versions = docs.list_versions(OWNER_ID, NOTE_ID)
    assert store.snapshot_waited_for_gc is True
    assert report.blobs_deleted == 1
    assert len(versions) == 1
    assert docs.version_text(OWNER_ID, NOTE_ID, versions[0].id) == "same text"
    with database.connect() as conn:
        row = conn.execute(
            "SELECT sha256 FROM blobs WHERE sha256 = ?", (sha256,)
        ).fetchone()
    assert row is not None


def test_blob_delete_failure_keeps_row_and_next_run_retries(
    database: Database,
    tmp_path: Path,
    clock: FakeClock,
) -> None:
    _setup_account(database, clock)
    store = FailingOnceBlobStore(LocalBlobStore(tmp_path / "blobs"))
    sha256 = _insert_blob(database, store, clock, b"retry me")

    first = run_maintenance(database, store, clock)

    with database.connect() as conn:
        row_after_failure = conn.execute(
            "SELECT 1 FROM blobs WHERE sha256 = ?", (sha256,)
        ).fetchone()
    assert first.blobs_deleted == 0
    assert row_after_failure is not None
    assert store.get(sha256) == b"retry me"

    second = run_maintenance(database, store, clock)

    with database.connect() as conn:
        row_after_retry = conn.execute(
            "SELECT 1 FROM blobs WHERE sha256 = ?", (sha256,)
        ).fetchone()
    assert second.blobs_deleted == 1
    assert row_after_retry is None
    assert store.delete_calls == [sha256, sha256]


def test_missing_unreferenced_blob_file_is_cleaned_up(
    database: Database,
    tmp_path: Path,
    clock: FakeClock,
) -> None:
    _setup_account(database, clock)
    store = LocalBlobStore(tmp_path / "blobs")
    sha256 = _insert_blob(database, store, clock, b"already missing")
    store.delete(sha256)

    report = run_maintenance(database, store, clock)

    with database.connect() as conn:
        row = conn.execute(
            "SELECT 1 FROM blobs WHERE sha256 = ?", (sha256,)
        ).fetchone()
    assert report.blobs_deleted == 1
    assert row is None


def test_tree_ops_and_feed_events_expire_only_when_older_than_cutoff(
    database: Database,
    tmp_path: Path,
    clock: FakeClock,
) -> None:
    _setup_account(database, clock)
    blobs = LocalBlobStore(tmp_path / "blobs")
    now = clock.now()
    with database.connect() as conn:
        for op_id, age in [
            ("old", timedelta(days=7, seconds=1)),
            ("boundary", timedelta(days=7)),
            ("recent", timedelta(days=1)),
        ]:
            conn.execute(
                """INSERT INTO tree_ops
                   (device_session_id, op_id, vault_id, result_json, created_at)
                   VALUES (?, ?, ?, '{}', ?)""",
                (SESSION_ID, op_id, VAULT_ID, format_utc(now - age)),
            )
        for node_id, age in [
            ("old", timedelta(days=30, seconds=1)),
            ("boundary", timedelta(days=30)),
            ("recent", timedelta(days=1)),
        ]:
            write_event(
                conn,
                VAULT_ID,
                node_id,
                "note.content",
                format_utc(now - age),
            )

    report = run_maintenance(database, blobs, clock)

    with database.connect() as conn:
        op_ids = {row[0] for row in conn.execute("SELECT op_id FROM tree_ops")}
        node_ids = {row[0] for row in conn.execute("SELECT node_id FROM feed_events")}
    assert report.tree_ops_deleted == 1
    assert report.feed_events_deleted == 1
    assert op_ids == {"boundary", "recent"}
    assert node_ids == {"boundary", "recent"}


def test_blob_fixture_hash_matches_content_address(
    database: Database,
    tmp_path: Path,
    clock: FakeClock,
) -> None:
    _setup_account(database, clock)
    blobs = LocalBlobStore(tmp_path / "blobs")

    assert _insert_blob(database, blobs, clock, b"data") == hashlib.sha256(
        b"data"
    ).hexdigest()
