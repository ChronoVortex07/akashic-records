from __future__ import annotations

import hashlib
import threading
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import timedelta
from pathlib import Path

from pycrdt import Doc, Text

from knowledge_api.clock import format_utc
from knowledge_api.db import Database
from knowledge_api.sync.blobs import BlobStore, LocalBlobStore
from knowledge_api.sync.documents import DocumentService, Editor
from knowledge_api.sync.feed_store import write_event
from knowledge_api.sync.maintenance import run_maintenance
from tests.conftest import FakeClock


OWNER_ID = "01" * 16
VAULT_ID = "10" * 16
NOTE_ID = "30" * 16
SECOND_NOTE_ID = "31" * 16
SESSION_ID = "40" * 16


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
) -> None:
    with database.connect() as conn:
        conn.execute(
            """INSERT INTO versions
               (id, node_id, created_at, reason, sha256, size)
               VALUES (?, ?, ?, 'idle', ?, ?)""",
            (version_id, node_id, created_at, sha256, size),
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
