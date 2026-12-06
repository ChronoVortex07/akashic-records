from __future__ import annotations

import hashlib
import json
import multiprocessing
import os
import sqlite3
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from threading import Barrier, Event

import pytest

import knowledge_api.sync.files as file_module
from knowledge_api.audit import AuditLog
from knowledge_api.clock import format_utc
from knowledge_api.config import PIECE_BYTES, Settings
from knowledge_api.db import Database
from knowledge_api.sync import policy
from knowledge_api.sync.blobs import LocalBlobStore
from knowledge_api.sync.files import (
    FileService,
    FileTooLarge,
    PieceMismatch,
    RangeNotSatisfiable,
    TooManyUploads,
    UploadMismatch,
)
from knowledge_api.sync.maintenance import run_maintenance
from knowledge_api.sync.models import TreeOp
from knowledge_api.sync.policy import NotVisible, Permission, VaultRole
from knowledge_api.sync.quota import QuotaExceeded
from knowledge_api.sync.staging import StagingStore
from knowledge_api.sync.tree import TreeService
from tests.conftest import FakeClock, make_share
from tests.test_sync_documents import RecordingNotifier, _insert_node, _insert_user, _insert_vault


OWNER = "01" * 16
OTHER = "02" * 16
VAULT = "10" * 16
OTHER_VAULT = "20" * 16
NODE = "30" * 16
SECOND = "31" * 16
FOREIGN = "32" * 16
SESSION = "40" * 16
PHONE = "41" * 16
JPEG = b"\xff\xd8\xffthumbnail-jpeg"
WEBP = b"RIFF\x0f\x00\x00\x00WEBPthumbnail-webp"


def digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


@dataclass
class Harness:
    db: Database
    files: FileService
    blobs: LocalBlobStore
    staging: StagingStore
    clock: FakeClock
    notifier: RecordingNotifier
    tree: TreeService
    settings: Settings

    def start(self, data=b"hello", *, node=NODE, session=SESSION, base=None, intent=None, user=OWNER):
        return self.files.start_upload(
            user, session, VAULT, node, digest(data), len(data), base,
            intent or digest(f"{node}:{digest(data)}:{base}".encode())[:32]
        )

    def stage(self, data=b"hello", *, node=NODE, session=SESSION, base=None, user=OWNER):
        upload = self.start(data, node=node, session=session, base=base, user=user)
        assert upload.status == "open"
        assert upload.upload_id is not None
        for index in upload.missing:
            piece = data[index * PIECE_BYTES : (index + 1) * PIECE_BYTES]
            self.files.put_piece(user, session, upload.upload_id, index, piece, digest(piece))
        return upload.upload_id

    def commit(self, data=b"hello", *, node=NODE, session=SESSION, base=None, user=OWNER):
        upload = self.stage(data, node=node, session=session, base=base, user=user)
        return self.files.commit_upload(user, session, upload)

    def scalar(self, sql, args=()):
        with self.db.connect() as conn:
            return conn.execute(sql, args).fetchone()[0]

    def quota(self, value):
        with self.db.connect() as conn:
            conn.execute("UPDATE users SET quota_bytes = ? WHERE id = ?", (value, OWNER))


@pytest.fixture
def h(database: Database, settings: Settings, clock: FakeClock, tmp_path: Path):
    for user, vault, name in [(OWNER, VAULT, "Owner"), (OTHER, OTHER_VAULT, "Other")]:
        _insert_user(database, clock, user, f"{user}@example.com", name, role="member")
        _insert_vault(database, clock, vault, user)
    with database.connect() as conn:
        conn.execute("UPDATE users SET quota_bytes = 1000000000")
        for session, name in [(SESSION, "iPad"), (PHONE, "Android")]:
            conn.execute(
                """INSERT INTO device_sessions
                   (id, user_id, name, created_at, last_seen_at, expires_at)
                   VALUES (?, ?, ?, ?, ?, ?)""",
                (session, OWNER, name, format_utc(clock.now()),
                 format_utc(clock.now()), "2030-01-01T00:00:00Z"),
            )
    for node, vault in [(NODE, VAULT), (SECOND, VAULT), (FOREIGN, OTHER_VAULT)]:
        _insert_node(database, clock, node, vault, kind="file")
    blobs = LocalBlobStore(tmp_path / "blobs")
    staging = StagingStore(tmp_path / "staging")
    notifier = RecordingNotifier(database, [], [])
    audit = AuditLog(database, clock)
    return Harness(
        database, FileService(database, blobs, staging, clock, notifier, audit, settings),
        blobs, staging, clock, notifier, TreeService(database, audit, clock, notifier), settings,
    )


def test_start_commits_immediately_when_content_unchanged(h):
    first = h.commit()
    h.quota(0)
    start = h.start()
    assert (start.status, start.upload_id, start.missing) == ("committed", None, [])
    assert start.result == first
    assert h.scalar("SELECT count(*) FROM versions") == 1
    assert len(h.notifier.published) == 2


def test_start_skips_transfer_when_owner_holds_blob(h):
    h.commit()
    h.quota(0)
    start = h.start(node=SECOND)
    assert start.status == "committed" and start.upload_id is None
    assert start.result.node.id == SECOND
    assert start.result.node.content.sha256 == digest(b"hello")
    assert h.scalar("SELECT count(*) FROM versions") == 2
    assert h.scalar("SELECT count(*) FROM blobs") == 1
    assert h.files.storage(OWNER).used_bytes == 5


def test_start_never_skips_for_blob_held_by_another_owner(h):
    h.commit()
    start = h.files.start_upload(OTHER, "42" * 16, OTHER_VAULT, FOREIGN, digest(b"hello"), 5, None, "aa" * 16)
    assert start.status == "open" and start.missing == [0]
    assert start.result is None
    assert h.files.storage(OTHER).used_bytes == 5


@pytest.mark.parametrize("reference", ["file", "note", "thumbnail"])
def test_shared_editor_cannot_dedupe_owners_private_blob(h, reference):
    from knowledge_api.sync.documents import DocumentService
    from tests.test_api_sync import _document_state

    # Both vaults belong to OWNER, but OTHER can read only the shared one.
    with h.db.connect() as conn:
        conn.execute("UPDATE vaults SET owner_id = ? WHERE id = ?", (OWNER, OTHER_VAULT))
    make_share(h.db, OTHER_VAULT, OTHER, "editor")
    data = b"private content"
    if reference == "note":
        note = "33" * 16
        _insert_node(h.db, h.clock, note, VAULT, kind="note")
        documents = DocumentService(h.db, h.blobs, h.clock, h.notifier)
        documents.store(note, _document_state(data.decode()), [])
        version = documents.list_versions(OWNER, note)[0]
        with pytest.raises(NotVisible):
            documents.version_text(OTHER, note, version.id)
    else:
        version = h.commit(data)
        if reference == "thumbnail":
            h.files.put_thumbnail(OWNER, SESSION, NODE, version.version_id, JPEG, "image/jpeg")
            data = JPEG
            with pytest.raises(NotVisible):
                h.files.get_thumbnail(OTHER, NODE, version.version_id)
        else:
            with pytest.raises(NotVisible):
                h.files.read_range(OTHER, NODE, version.version_id, 0, None)

    start = h.files.start_upload(OTHER, PHONE, OTHER_VAULT, FOREIGN,
                                 digest(data), len(data), None, "ab" * 16)
    assert start.status == "open" and start.result is None
    assert h.scalar("SELECT count(*) FROM versions WHERE node_id = ?", (FOREIGN,)) == 0
    unknown = h.files.start_upload(OTHER, PHONE, OTHER_VAULT, FOREIGN,
                                   digest(b"unknown content"), len(data), None, "ac" * 16)
    assert (start.status, start.missing) == (unknown.status, unknown.missing)
    # Supplying the actual bytes remains legitimate and deduplicates storage.
    h.files.put_piece(OTHER, PHONE, start.upload_id, 0, data, digest(data))
    result = h.files.commit_upload(OTHER, PHONE, start.upload_id)
    assert h.files.read_range(OTHER, FOREIGN, result.version_id, 0, None)[0] == data


def test_readable_shared_blob_deduplication_charges_the_destination_owner(h):
    h.commit()
    make_share(h.db, VAULT, OTHER, "viewer")
    with h.db.connect() as conn:
        conn.execute("UPDATE users SET quota_bytes = 4 WHERE id = ?", (OTHER,))
    with pytest.raises(QuotaExceeded):
        h.files.start_upload(OTHER, PHONE, OTHER_VAULT, FOREIGN, digest(b"hello"), 5, None, "ad" * 16)
    with h.db.connect() as conn:
        conn.execute("UPDATE users SET quota_bytes = 5 WHERE id = ?", (OTHER,))
    result = h.files.start_upload(OTHER, PHONE, OTHER_VAULT, FOREIGN, digest(b"hello"), 5, None, "ad" * 16)
    assert result.status == "committed"
    assert h.files.storage(OTHER).used_bytes == 5
    assert h.files.read_range(OTHER, FOREIGN, result.result.version_id, 0, None)[0] == b"hello"


def test_resume_returns_missing_pieces(h):
    data = b"a" * PIECE_BYTES + b"tail"
    start = h.start(data)
    assert start.missing == [0, 1]
    assert h.files.put_piece(OWNER, SESSION, start.upload_id, 1, b"tail", digest(b"tail")) == [0]
    h.clock.advance(10)
    resumed = h.start(data)
    assert resumed.upload_id == start.upload_id and resumed.missing == [0]
    assert h.files.storage(OWNER).used_bytes == len(data)
    assert h.scalar("SELECT last_activity_at FROM uploads") == format_utc(h.clock.now())


def test_piece_hash_mismatch_is_refused(h):
    start = h.start()
    with pytest.raises(PieceMismatch):
        h.files.put_piece(OWNER, SESSION, start.upload_id, 0, b"hello", digest(b"wrong"))
    assert h.start().missing == [0]


@pytest.mark.parametrize("index,data", [(-1, b"hello"), (1, b"hello"), (0, b"hell"), (0, b"helloo")])
def test_piece_bounds_and_exact_length(h, index, data):
    start = h.start()
    with pytest.raises(PieceMismatch):
        h.files.put_piece(OWNER, SESSION, start.upload_id, index, data, digest(data))
    assert h.start().missing == [0]


def test_piece_from_other_session_is_not_visible(h):
    start = h.start()
    with pytest.raises(NotVisible):
        h.files.put_piece(OWNER, PHONE, start.upload_id, 0, b"hello", digest(b"hello"))
    assert h.start().missing == [0]


def test_upload_ids_are_bound_to_user_and_session_for_commit_too(h):
    upload = h.stage()
    for user, session in [(OTHER, SESSION), (OWNER, PHONE)]:
        with pytest.raises(NotVisible):
            h.files.commit_upload(user, session, upload)
        with pytest.raises(NotVisible):
            h.files.put_piece(user, session, upload, 0, b"hello", digest(b"hello"))


def test_commit_verifies_whole_file(h):
    upload = h.stage()
    h.staging.write(upload, 0, b"wrong")
    with pytest.raises(UploadMismatch):
        h.files.commit_upload(OWNER, SESSION, upload)
    assert h.scalar("SELECT count(*) FROM versions") == 0
    assert h.scalar("SELECT count(*) FROM uploads") == 0
    assert h.scalar("SELECT used_bytes FROM users WHERE id = ?", (OWNER,)) == 0
    assert h.staging.ids() == set()
    assert h.notifier.published == [(VAULT, 1), (VAULT, 2)]
    assert h.notifier.rows_were_committed == [True, True]


def test_unreceived_zero_filled_piece_cannot_be_committed(h):
    start = h.start(b"\0" * 10)
    with pytest.raises(UploadMismatch):
        h.files.commit_upload(OWNER, SESSION, start.upload_id)
    assert h.scalar("SELECT count(*) FROM versions") == 0


def test_commit_sets_current_and_emits_node_upsert_without_revision_bump(h):
    revision = h.scalar("SELECT revision FROM nodes WHERE id = ?", (NODE,))
    result = h.commit()
    assert result.node.revision == revision
    assert result.node.content.version_id == result.version_id
    assert result.node.content.size == 5
    assert h.scalar("SELECT current_version_id FROM nodes WHERE id = ?", (NODE,)) == result.version_id
    assert h.scalar("SELECT kind FROM versions") == "file"
    assert h.scalar("SELECT reason FROM versions") == "upload"
    page = h.tree.feed(OWNER, VAULT, 0)
    assert [(event.kind, event.node) for event in page.events] == [
        ("node.upsert", result.node),
        ("node.upsert", result.node),
    ]
    assert h.notifier.rows_were_committed == [True, True]
    with h.db.connect() as conn:
        audit = conn.execute("SELECT * FROM audit_events WHERE action = 'file.committed'").fetchone()
    assert audit["target_id"] == NODE and json.loads(audit["details_json"]) == {"size": 5}
    assert h.files.storage(OWNER).used_bytes == 5


def test_incoming_received_counts_verified_piece_bytes(h):
    data = b"a" * PIECE_BYTES + b"tail"
    started = h.start(data)

    initial = next(node for node in h.tree.get_tree(OWNER, VAULT).nodes if node.id == NODE)
    assert initial.incoming.received == 0

    h.files.put_piece(
        OWNER,
        SESSION,
        started.upload_id,
        0,
        data[:PIECE_BYTES],
        digest(data[:PIECE_BYTES]),
    )
    partial = next(node for node in h.tree.get_tree(OWNER, VAULT).nodes if node.id == NODE)
    assert partial.incoming.received == PIECE_BYTES

    h.files.put_piece(
        OWNER,
        SESSION,
        started.upload_id,
        1,
        b"tail",
        digest(b"tail"),
    )
    complete = next(node for node in h.tree.get_tree(OWNER, VAULT).nodes if node.id == NODE)
    assert complete.incoming.received == len(data)


def test_incoming_names_the_uploading_device(h):
    h.start(b"from phone", session=PHONE)

    node = next(node for node in h.tree.get_tree(OWNER, VAULT).nodes if node.id == NODE)

    assert node.incoming.device_name == "Android"


def test_incoming_absent_for_a_new_version_of_existing_content(h):
    current = h.commit(b"current")
    before = h.scalar("SELECT count(*) FROM feed_events")

    h.start(b"replacement", base=current.version_id)
    node = next(node for node in h.tree.get_tree(OWNER, VAULT).nodes if node.id == NODE)

    assert node.content == current.node.content
    assert node.incoming is None
    assert h.scalar("SELECT count(*) FROM feed_events") == before


def test_most_recently_active_upload_is_described(h):
    first_data = b"first"
    first = h.start(first_data, session=SESSION, intent="11" * 16)
    h.clock.advance(1)
    second_data = b"second"
    h.start(second_data, session=PHONE, intent="22" * 16)

    node = next(node for node in h.tree.get_tree(OWNER, VAULT).nodes if node.id == NODE)
    assert node.incoming.sha256 == digest(second_data)
    assert node.incoming.device_name == "Android"

    h.clock.advance(1)
    h.files.put_piece(
        OWNER,
        SESSION,
        first.upload_id,
        0,
        first_data,
        digest(first_data),
    )

    node = next(node for node in h.tree.get_tree(OWNER, VAULT).nodes if node.id == NODE)
    assert node.incoming.sha256 == digest(first_data)
    assert node.incoming.device_name == "iPad"


def test_newest_wins_keeps_previous_and_reports_replaced(h):
    first = h.commit(b"first")
    left = h.stage(b"left", base=first.version_id)
    right = h.stage(b"right", session=PHONE, base=first.version_id)
    h.clock.advance(1)
    second = h.files.commit_upload(OWNER, SESSION, left)
    assert second.replaced is None
    h.clock.advance(1)
    third = h.files.commit_upload(OWNER, PHONE, right)
    assert third.replaced.version_id == second.version_id
    assert third.replaced.device_name == "iPad"
    versions = h.files.list_versions(OWNER, NODE)
    assert [v.id for v in versions] == [third.version_id, second.version_id, first.version_id]
    assert [v.device_name for v in versions] == ["Android", "iPad", "iPad"]
    assert all(v.author_display_name == "Owner" for v in versions)
    assert h.files.read_range(OWNER, NODE, second.version_id, 0, None) == (b"left", 0, 4)


@pytest.mark.parametrize("trash_before_start", [False, True])
def test_commit_into_trashed_node_is_kept_as_its_newest_version(h, trash_before_start):
    def trash():
        revision = h.scalar("SELECT revision FROM nodes WHERE id = ?", (NODE,))
        h.tree.apply_ops(OWNER, SESSION, VAULT, [TreeOp("50" * 16, "delete", NODE, expected_revision=revision)])

    if trash_before_start:
        trash()
    upload = h.stage()
    if not trash_before_start:
        trash()
    result = h.files.commit_upload(OWNER, SESSION, upload)
    assert h.scalar("SELECT current_version_id FROM nodes WHERE id = ?", (NODE,)) == result.version_id
    assert h.scalar("SELECT deleted_at FROM nodes WHERE id = ?", (NODE,)) is not None
    assert all(node.id != NODE for node in h.tree.get_tree(OWNER, VAULT).nodes)
    revision = result.node.revision
    h.tree.apply_ops(OWNER, SESSION, VAULT, [TreeOp("51" * 16, "restore", NODE, expected_revision=revision)])
    assert next(node for node in h.tree.get_tree(OWNER, VAULT).nodes if node.id == NODE).content == result.node.content


def test_commit_is_idempotent(h):
    first = h.commit(b"first")
    upload = h.stage(b"second", base=None)
    result = h.files.commit_upload(OWNER, SESSION, upload)
    assert result.replaced.version_id == first.version_id
    h.commit(b"third", session=PHONE)
    count = len(h.notifier.published)
    assert h.files.commit_upload(OWNER, SESSION, upload) == result
    assert h.scalar("SELECT status FROM uploads WHERE id = ?", (upload,)) == "committed"
    assert h.scalar("SELECT count(*) FROM versions") == 3
    assert len(h.notifier.published) == count


def test_zero_byte_file_commits_without_pieces(h):
    start = h.start(b"")
    assert start.missing == []
    result = h.files.commit_upload(OWNER, SESSION, start.upload_id)
    assert result.node.content.size == 0
    assert h.files.read_range(OWNER, NODE, result.version_id, 0, None) == (b"", 0, 0)


def test_size_over_limit_is_refused(h):
    with pytest.raises(FileTooLarge) as error:
        h.files.start_upload(OWNER, SESSION, VAULT, NODE, digest(b"x"), h.settings.max_file_bytes + 1, None, "aa" * 16)
    assert error.value.max_file_bytes == 268_435_456
    assert h.scalar("SELECT count(*) FROM uploads") == 0


def test_quota_refusal_audits_and_reserves_nothing(h):
    h.quota(4)
    with pytest.raises(QuotaExceeded) as error:
        h.start()
    assert (error.value.used_bytes, error.value.quota_bytes, error.value.owner_user_id) == (0, 4, OWNER)
    assert h.scalar("SELECT count(*) FROM uploads") == 0
    assert h.staging.ids() == set()
    assert h.files.storage(OWNER).used_bytes == 0
    with h.db.connect() as conn:
        audit = conn.execute("SELECT * FROM audit_events WHERE action = 'quota.refused'").fetchone()
    assert audit["actor_user_id"] == OWNER and audit["device_session_id"] == SESSION
    assert json.loads(audit["details_json"]) == {"size": 5}


def test_concurrent_starts_cannot_both_pass_quota(h):
    h.quota(5)
    barrier = Barrier(2)

    def start(node):
        barrier.wait(timeout=5)
        try:
            return h.start(node=node).status
        except QuotaExceeded:
            return "refused"

    with ThreadPoolExecutor(2) as executor:
        results = list(executor.map(start, [NODE, SECOND]))
    assert sorted(results) == ["open", "refused"]
    assert h.scalar("SELECT count(*) FROM uploads") == 1
    assert h.files.storage(OWNER).used_bytes == 5


def test_ninth_open_upload_is_refused(h):
    h.commit(b"committed")
    starts = [h.start(bytes([i])) for i in range(8)]
    assert h.start(b"\0").upload_id == starts[0].upload_id
    with pytest.raises(TooManyUploads):
        h.start(b"ninth")
    with h.db.connect() as conn:
        conn.execute("UPDATE uploads SET status = 'committing' WHERE id = ?", (starts[0].upload_id,))
    with pytest.raises(TooManyUploads):
        h.start(b"still ninth")


def test_a_piece_sent_during_commit_is_refused_and_the_committed_blob_matches_its_hash(h, monkeypatch):
    upload = h.stage()
    verifying, release, piece_started = Event(), Event(), Event()
    original = h.staging.sha256

    def paused_hash(upload_id):
        verifying.set()
        assert release.wait(5)
        return original(upload_id)

    monkeypatch.setattr(h.staging, "sha256", paused_hash)

    def piece():
        piece_started.set()
        with pytest.raises(PieceMismatch):
            h.files.put_piece(OWNER, SESSION, upload, 0, b"wrong", digest(b"wrong"))

    with ThreadPoolExecutor(2) as executor:
        commit = executor.submit(h.files.commit_upload, OWNER, SESSION, upload)
        try:
            assert verifying.wait(5)
            assert h.scalar("SELECT status FROM uploads WHERE id = ?", (upload,)) == "committing"
            write = executor.submit(piece)
            assert piece_started.wait(5)
        finally:
            release.set()
        result = commit.result(timeout=5)
        write.result(timeout=5)
    assert h.blobs.get(result.node.content.sha256) == b"hello"


def test_restore_creates_new_current_version_without_new_bytes(h):
    first = h.commit(b"first")
    h.clock.advance(1)
    second = h.commit(b"second", base=first.version_id)
    before = h.files.storage(OWNER).used_bytes
    h.quota(0)
    h.clock.advance(1)
    node = h.files.restore_version(OWNER, PHONE, NODE, first.version_id)
    assert node.content.version_id not in {first.version_id, second.version_id}
    assert node.content.sha256 == first.node.content.sha256
    assert node.revision == first.node.revision
    assert h.files.storage(OWNER).used_bytes == before
    assert h.files.list_versions(OWNER, NODE)[0].reason == "restored"
    assert h.scalar("SELECT count(*) FROM audit_events WHERE action = 'version.restored'") == 1
    with h.db.connect() as conn:
        audit = conn.execute("SELECT target_type, target_id FROM audit_events WHERE action = 'version.restored'").fetchone()
    assert tuple(audit) == ("version", first.version_id)
    assert h.notifier.rows_were_committed == [True, True, True, True]
    assert h.tree.feed(OWNER, VAULT, 0).events[-1].node == node


def test_read_range_checks_permission_and_version(h):
    result = h.commit()
    other = h.commit(b"other", node=SECOND)
    assert h.files.read_range(OWNER, NODE, result.version_id, 1, 3) == (b"ell", 1, 5)
    assert h.files.read_range(OWNER, NODE, result.version_id, 3, 999) == (b"lo", 3, 5)
    for user, node, version in [(OTHER, NODE, result.version_id), (OWNER, NODE, other.version_id),
                                (OWNER, NODE, "ff" * 16)]:
        with pytest.raises(NotVisible):
            h.files.read_range(user, node, version, 0, None)
        with pytest.raises(NotVisible):
            h.files.restore_version(user, SESSION, node, version)
    with pytest.raises(NotVisible):
        h.files.list_versions(OTHER, NODE)


def test_content_thumbnail_round_trip(h):
    jpeg_version = h.commit(b"jpeg source", node=NODE)
    webp_version = h.commit(b"webp source", node=SECOND)
    content_sequences = (
        h.scalar("SELECT content_seq FROM nodes WHERE id = ?", (NODE,)),
        h.scalar("SELECT content_seq FROM nodes WHERE id = ?", (SECOND,)),
    )

    assert h.files.put_content_thumbnail(
        OWNER, SESSION, NODE, jpeg_version.node.content.sha256, JPEG, "image/jpeg"
    ) is True
    assert h.files.put_content_thumbnail(
        OWNER, SESSION, SECOND, webp_version.node.content.sha256, WEBP, "image/webp"
    ) is True

    assert h.files.get_content_thumbnail(
        OWNER, NODE, jpeg_version.node.content.sha256
    ) == JPEG
    assert h.files.get_content_thumbnail(
        OWNER, SECOND, webp_version.node.content.sha256
    ) == WEBP
    assert (
        h.scalar("SELECT content_seq FROM nodes WHERE id = ?", (NODE,)),
        h.scalar("SELECT content_seq FROM nodes WHERE id = ?", (SECOND,)),
    ) == content_sequences


def test_thumbnail_accepted_for_open_upload_before_commit(h):
    data = b"incoming content"
    started = h.start(data)

    assert h.files.put_content_thumbnail(
        OWNER, SESSION, NODE, digest(data), JPEG, "image/jpeg"
    ) is True
    assert h.files.get_content_thumbnail(OWNER, NODE, digest(data)) == JPEG
    assert h.scalar("SELECT status FROM uploads WHERE id = ?", (started.upload_id,)) == "open"


def test_thumbnail_for_unreferenced_content_is_refused(h):
    sha256 = digest(b"not a version or upload")

    with pytest.raises(NotVisible):
        h.files.put_content_thumbnail(
            OWNER, SESSION, NODE, sha256, JPEG, "image/jpeg"
        )

    assert h.scalar("SELECT count(*) FROM thumbnails") == 0
    assert h.scalar("SELECT count(*) FROM blobs") == 0


def test_upload_thumbnail_becomes_the_version_thumbnail(h):
    data = b"preview first"
    h.start(data)
    assert h.files.put_content_thumbnail(
        OWNER, SESSION, NODE, digest(data), JPEG, "image/jpeg"
    ) is True

    result = h.files.commit_upload(OWNER, SESSION, h.stage(data))

    assert h.files.get_thumbnail(OWNER, NODE, result.version_id) == JPEG
    assert h.files.get_content_thumbnail(OWNER, NODE, digest(data)) == JPEG
    assert h.scalar("SELECT count(*) FROM thumbnails") == 1


def test_commit_result_carries_thumbnail_flag(h):
    data = b"previewed content"
    started = h.start(data)
    assert h.files.put_content_thumbnail(
        OWNER, SESSION, NODE, digest(data), JPEG, "image/jpeg"
    ) is True
    incoming = next(
        node for node in h.tree.get_tree(OWNER, VAULT).nodes if node.id == NODE
    ).incoming
    assert incoming is not None and incoming.thumbnail is True
    h.files.put_piece(
        OWNER,
        SESSION,
        started.upload_id,
        0,
        data,
        digest(data),
    )

    result = h.files.commit_upload(OWNER, SESSION, started.upload_id)

    assert result.node.content.thumbnail is True
    assert result.node.incoming is None


def test_restored_version_keeps_its_thumbnail(h):
    first = h.commit(b"first")
    assert h.files.put_content_thumbnail(
        OWNER, SESSION, NODE, first.node.content.sha256, JPEG, "image/jpeg"
    ) is True
    h.commit(b"second", base=first.version_id)

    restored = h.files.restore_version(OWNER, SESSION, NODE, first.version_id)

    assert restored.content.sha256 == first.node.content.sha256
    assert h.files.get_thumbnail(OWNER, NODE, restored.content.version_id) == JPEG
    assert h.scalar("SELECT count(*) FROM thumbnails") == 1


def test_version_thumbnail_methods_alias_content(h):
    version = h.commit(b"aliased content")
    sha256 = version.node.content.sha256

    assert h.files.put_thumbnail(
        OWNER, SESSION, NODE, version.version_id, JPEG, "image/jpeg"
    ) is True
    assert h.files.get_content_thumbnail(OWNER, NODE, sha256) == JPEG
    assert h.files.put_content_thumbnail(
        OWNER, SESSION, NODE, sha256, WEBP, "image/webp"
    ) is False
    assert h.files.get_thumbnail(OWNER, NODE, version.version_id) == JPEG


def test_thumbnail_store_announces_current_and_incoming_only(h):
    older = h.commit(b"older")
    current = h.commit(b"current", base=older.version_id)
    incoming_data = b"incoming"
    h.start(incoming_data, node=SECOND)
    before_sequence = h.scalar(
        "SELECT sequence FROM vault_feed_state WHERE vault_id = ?", (VAULT,)
    )
    published_before = len(h.notifier.published)
    content_sequences = {
        NODE: h.scalar("SELECT content_seq FROM nodes WHERE id = ?", (NODE,)),
        SECOND: h.scalar("SELECT content_seq FROM nodes WHERE id = ?", (SECOND,)),
    }

    assert h.files.put_content_thumbnail(
        OWNER, SESSION, NODE, current.node.content.sha256, JPEG, "image/jpeg"
    ) is True
    assert h.files.put_content_thumbnail(
        OWNER, SESSION, SECOND, digest(incoming_data), WEBP, "image/webp"
    ) is True
    assert h.files.put_content_thumbnail(
        OWNER, SESSION, NODE, older.node.content.sha256, WEBP, "image/webp"
    ) is True

    with h.db.connect() as conn:
        events = conn.execute(
            """SELECT seq, node_id, kind FROM feed_events
               WHERE vault_id = ? AND seq > ? ORDER BY seq""",
            (VAULT, before_sequence),
        ).fetchall()
    assert [tuple(row) for row in events] == [
        (before_sequence + 1, NODE, "node.upsert"),
        (before_sequence + 2, SECOND, "node.upsert"),
    ]
    assert h.notifier.published[published_before:] == [
        (VAULT, before_sequence + 1),
        (VAULT, before_sequence + 2),
    ]
    assert h.notifier.rows_were_committed[published_before:] == [True, True]
    assert {
        NODE: h.scalar("SELECT content_seq FROM nodes WHERE id = ?", (NODE,)),
        SECOND: h.scalar("SELECT content_seq FROM nodes WHERE id = ?", (SECOND,)),
    } == content_sequences


@pytest.mark.parametrize(
    ("data", "content_type"),
    [
        (b"<html>active content</html>", "image/jpeg"),
        (b"\x89PNG\r\n\x1a\nimage", "image/jpeg"),
        (b"\xff\xd8", "image/jpeg"),
        (b"NOPE\x0f\x00\x00\x00WEBPthumbnail-webp", "image/webp"),
        (b"RIFF\x0f\x00\x00\x00NOPEthumbnail-webp", "image/webp"),
        (b"RIFF\x00\x00\x00", "image/webp"),
        (b"\xff\xd8\xff" + b"x" * (49_153 - 3), "image/jpeg"),
        (JPEG, "text/html"),
    ],
)
def test_thumbnail_with_html_bytes_is_refused(h, data, content_type):
    version = h.commit()

    with pytest.raises(file_module.InvalidThumbnail):
        h.files.put_thumbnail(
            OWNER, SESSION, NODE, version.version_id, data, content_type
        )

    assert h.scalar("SELECT count(*) FROM thumbnails") == 0


def test_first_thumbnail_wins(h):
    version = h.commit()

    assert h.files.put_thumbnail(
        OWNER, SESSION, NODE, version.version_id, JPEG, "image/jpeg"
    ) is True
    assert h.files.put_thumbnail(
        OWNER, SESSION, NODE, version.version_id, WEBP, "image/webp"
    ) is False

    assert h.files.get_thumbnail(OWNER, NODE, version.version_id) == JPEG
    assert h.scalar("SELECT count(*) FROM thumbnails") == 1


def test_concurrent_first_thumbnail_wins(h):
    version = h.commit()
    barrier = Barrier(2)

    def put(candidate):
        session_id, data, content_type = candidate
        barrier.wait(timeout=5)
        try:
            outcome = h.files.put_thumbnail(
                OWNER, session_id, NODE, version.version_id, data, content_type
            )
        except Exception as error:
            outcome = error
        return data, outcome

    candidates = [
        (SESSION, JPEG, "image/jpeg"),
        (PHONE, WEBP, "image/webp"),
    ]
    with ThreadPoolExecutor(2) as executor:
        results = list(executor.map(put, candidates))

    errors = [outcome for _, outcome in results if isinstance(outcome, Exception)]
    assert errors == []
    assert sorted(outcome for _, outcome in results if isinstance(outcome, bool)) == [False, True]
    first_payload = next(data for data, stored in results if stored is True)
    assert h.scalar("SELECT count(*) FROM thumbnails") == 1
    assert h.files.get_thumbnail(OWNER, NODE, version.version_id) == first_payload


def test_thumbnail_requires_write_and_read_permission(h, monkeypatch):
    version = h.commit(node=NODE)
    other_version = h.commit(b"other", node=SECOND)
    original_vault_role = policy.vault_role
    assert h.files.put_thumbnail(
        OWNER, SESSION, NODE, version.version_id, JPEG, "image/jpeg"
    ) is True

    monkeypatch.setattr(policy, "vault_role", lambda *args: VaultRole.VIEWER)
    assert h.files.get_thumbnail(OWNER, NODE, version.version_id) == JPEG
    with pytest.raises(NotVisible):
        h.files.put_thumbnail(
            OWNER, SESSION, NODE, version.version_id, WEBP, "image/webp"
        )
    with pytest.raises(NotVisible):
        h.files.put_thumbnail(
            OWNER, SESSION, SECOND, other_version.version_id, WEBP, "image/webp"
        )

    monkeypatch.setattr(policy, "vault_role", original_vault_role)
    for operation in (
        lambda: h.files.put_thumbnail(
            OTHER, SESSION, NODE, version.version_id, WEBP, "image/webp"
        ),
        lambda: h.files.get_thumbnail(OTHER, NODE, version.version_id),
    ):
        with pytest.raises(NotVisible):
            operation()

    with h.db.connect() as conn:
        conn.execute(
            "UPDATE nodes SET deleted_at = ? WHERE id = ?",
            (format_utc(h.clock.now()), NODE),
        )
    with pytest.raises(NotVisible):
        h.files.get_thumbnail(OWNER, NODE, version.version_id)


@pytest.mark.parametrize("start,end", [(-1, None), (5, None), (2, 1)])
def test_unsatisfiable_ranges_report_size(h, start, end):
    result = h.commit()
    with pytest.raises(RangeNotSatisfiable) as error:
        h.files.read_range(OWNER, NODE, result.version_id, start, end)
    assert error.value.size == 5


def test_storage_reports_usage_and_limits(h):
    h.commit()
    h.start(b"pending")
    storage = h.files.storage(OWNER)
    assert (storage.used_bytes, storage.quota_bytes) == (12, 1000000000)
    assert (storage.max_file_bytes, storage.piece_bytes, storage.mobile_download_bytes) == (
        268_435_456, 4_194_304, 20_971_520,
    )


def test_policy_allow_trashed_is_opt_in_and_preserves_permissions(h):
    with h.db.connect() as conn:
        conn.execute("UPDATE nodes SET deleted_at = ? WHERE id = ?", (format_utc(h.clock.now()), NODE))
        with pytest.raises(NotVisible):
            policy.require_node(conn, OWNER, NODE, Permission.WRITE)
        assert policy.require_node(conn, OWNER, NODE, Permission.WRITE, allow_trashed=True)["id"] == NODE
        with pytest.raises(NotVisible):
            policy.require_node(conn, OTHER, NODE, Permission.WRITE, allow_trashed=True)


def test_start_requires_matching_vault_and_file_node(h):
    with pytest.raises(NotVisible):
        h.files.start_upload(OWNER, SESSION, OTHER_VAULT, NODE, digest(b"hello"), 5, None, "aa" * 16)
    with pytest.raises(NotVisible):
        h.files.start_upload(OTHER, SESSION, VAULT, NODE, digest(b"hello"), 5, None, "aa" * 16)
    with h.db.connect() as conn:
        conn.execute("UPDATE nodes SET kind = 'folder' WHERE id = ?", (NODE,))
    with pytest.raises(NotVisible):
        h.start()


def test_permission_is_rechecked_at_commit_and_restore_requires_write(h, monkeypatch):
    upload = h.stage()
    monkeypatch.setattr(policy, "vault_role", lambda *args: VaultRole.VIEWER)
    with pytest.raises(NotVisible):
        h.files.commit_upload(OWNER, SESSION, upload)
    monkeypatch.setattr(policy, "vault_role", lambda *args: VaultRole.OWNER)
    result = h.files.commit_upload(OWNER, SESSION, upload)
    monkeypatch.setattr(policy, "vault_role", lambda *args: VaultRole.VIEWER)
    with pytest.raises(NotVisible):
        h.files.restore_version(OWNER, SESSION, NODE, result.version_id)


def test_expiry_releases_only_idle_open_uploads_and_keeps_receipts(h):
    h.commit(b"committed")
    old = h.start(b"old")
    stuck = h.start(b"stuck")
    with h.db.connect() as conn:
        conn.execute("UPDATE uploads SET status = 'committing' WHERE id = ?", (stuck.upload_id,))
    h.clock.advance(24 * 60 * 60 - 1)
    assert h.files.expire_uploads() == 0
    fresh = h.start(b"fresh")
    h.clock.advance(1)
    assert h.files.expire_uploads() == 2
    assert h.staging.ids() == {fresh.upload_id}
    assert h.files.storage(OWNER).used_bytes == len(b"committedfresh")
    with pytest.raises(NotVisible):
        h.files.commit_upload(OWNER, SESSION, old.upload_id)


def test_adopt_holds_sqlite_write_lock(h, monkeypatch):
    upload = h.stage()
    adopt = h.blobs.adopt

    def checked_adopt(source, sha256):
        with h.db.connect() as conn:
            conn.execute("PRAGMA busy_timeout = 0")
            with pytest.raises(sqlite3.OperationalError, match="locked"):
                conn.execute("BEGIN IMMEDIATE")
        adopt(source, sha256)

    monkeypatch.setattr(h.blobs, "adopt", checked_adopt)
    h.files.commit_upload(OWNER, SESSION, upload)


@pytest.mark.parametrize("failure_at", ["adopt", "version"])
def test_failed_adoption_then_expiry_and_gc_leaves_no_untracked_blob(h, monkeypatch, failure_at):
    upload = h.stage()
    target, name = (h.blobs, "adopt") if failure_at == "adopt" else (h.files, "_new_version")
    original = getattr(target, name)
    delete = h.blobs.delete
    deleted = []

    def fail_after_write(*args):
        original(*args)
        raise OSError("injected failure after adoption")

    def checked_delete(sha256):
        with h.db.connect() as conn:
            conn.execute("PRAGMA busy_timeout = 0")
            with pytest.raises(sqlite3.OperationalError, match="locked"):
                conn.execute("BEGIN IMMEDIATE")
            assert conn.execute("SELECT 1 FROM versions WHERE sha256 = ?", (sha256,)).fetchone() is None
        delete(sha256)
        deleted.append(sha256)

    monkeypatch.setattr(target, name, fail_after_write)
    monkeypatch.setattr(h.blobs, "delete", checked_delete)
    with pytest.raises(OSError, match="injected failure after adoption"):
        h.files.commit_upload(OWNER, SESSION, upload)
    assert h.staging.path(upload).read_bytes() == b"hello"
    assert h.scalar("SELECT count(*) FROM versions") == 0
    assert h.scalar("SELECT count(*) FROM blobs") == 0
    assert h.files.storage(OWNER).used_bytes == 5

    h.clock.advance(24 * 60 * 60)
    assert h.files.expire_uploads() == 1
    run_maintenance(h.db, h.blobs, h.clock)
    assert h.scalar("SELECT count(*) FROM uploads") == 0
    assert h.scalar("SELECT count(*) FROM blobs") == 0
    assert h.files.storage(OWNER).used_bytes == 0
    assert h.staging.ids() == set()
    with pytest.raises(FileNotFoundError):
        h.blobs.get(digest(b"hello"))
    assert digest(b"hello") in deleted


@pytest.mark.parametrize("failure_at", ["adopt", "version"])
def test_failed_transaction_after_adopt_keeps_staging_for_retry(h, monkeypatch, failure_at):
    upload = h.stage()
    target, name = (h.blobs, "adopt") if failure_at == "adopt" else (h.files, "_new_version")
    original = getattr(target, name)

    def fail_after_write(*args):
        original(*args)
        raise OSError("injected failure after adoption")

    monkeypatch.setattr(target, name, fail_after_write)
    with pytest.raises(OSError):
        h.files.commit_upload(OWNER, SESSION, upload)
    assert h.staging.path(upload).read_bytes() == b"hello"
    assert h.scalar("SELECT count(*) FROM versions") == 0
    assert h.scalar("SELECT count(*) FROM blobs") == 0
    with pytest.raises(FileNotFoundError):
        h.blobs.get(digest(b"hello"))
    assert h.files.storage(OWNER).used_bytes == 5
    monkeypatch.setattr(target, name, original)
    result = h.files.commit_upload(OWNER, SESSION, upload)
    assert h.blobs.get(result.node.content.sha256) == b"hello"
    assert h.scalar("SELECT count(*) FROM blobs") == 1
    assert h.scalar("SELECT count(*) FROM versions") == 1
    assert h.staging.ids() == set()


@pytest.mark.parametrize("discard", ["expiry", "mismatch"])
def test_failed_rollback_cleanup_is_retried_before_discarding_upload(h, monkeypatch, discard):
    upload = h.stage()
    adopt, delete = h.blobs.adopt, h.blobs.delete

    def failed_adopt(source, sha256):
        adopt(source, sha256)
        raise OSError("injected failure after adoption")

    def failed_delete(sha256):
        raise OSError("injected unlink failure")

    monkeypatch.setattr(h.blobs, "adopt", failed_adopt)
    monkeypatch.setattr(h.blobs, "delete", failed_delete)
    with pytest.raises(OSError):
        h.files.commit_upload(OWNER, SESSION, upload)
    assert h.blobs.get(digest(b"hello")) == b"hello"
    assert h.staging.path(upload).read_bytes() == b"hello"
    assert h.scalar("SELECT count(*) FROM uploads") == 1

    if discard == "expiry":
        h.clock.advance(24 * 60 * 60)
        with pytest.raises(OSError, match="injected unlink failure"):
            h.files.expire_uploads()
        assert h.staging.path(upload).read_bytes() == b"hello"
        assert h.scalar("SELECT count(*) FROM uploads") == 1
    else:
        h.staging.delete(upload)
    monkeypatch.setattr(h.blobs, "delete", delete)
    if discard == "expiry":
        assert h.files.expire_uploads() == 1
    else:
        with pytest.raises(UploadMismatch):
            h.files.commit_upload(OWNER, SESSION, upload)
    run_maintenance(h.db, h.blobs, h.clock)
    assert h.scalar("SELECT count(*) FROM uploads") == 0
    assert h.scalar("SELECT count(*) FROM blobs") == 0
    assert h.files.storage(OWNER).used_bytes == 0
    with pytest.raises(FileNotFoundError):
        h.blobs.get(digest(b"hello"))


def test_resumed_piece_cannot_mutate_blob_after_failed_commit(h, monkeypatch):
    upload = h.stage()
    adopt = h.blobs.adopt

    def failed_adopt(source, sha256):
        adopt(source, sha256)
        raise OSError("injected failure")

    monkeypatch.setattr(h.blobs, "adopt", failed_adopt)
    with pytest.raises(OSError):
        h.files.commit_upload(OWNER, SESSION, upload)
    assert h.start().upload_id == upload
    assert h.files.put_piece(OWNER, SESSION, upload, 0, b"hello", digest(b"hello")) == []
    with pytest.raises(PieceMismatch):
        h.files.put_piece(OWNER, SESSION, upload, 0, b"wrong", digest(b"wrong"))
    monkeypatch.setattr(h.blobs, "adopt", adopt)
    h.files.commit_upload(OWNER, SESSION, upload)
    assert h.blobs.get(digest(b"hello")) == b"hello"


def test_failed_adoption_and_expiry_preserve_blob_referenced_by_another_upload(h, monkeypatch):
    upload = h.stage()
    shared = h.commit(node=SECOND)
    adopt = h.blobs.adopt

    def failed_adopt(source, sha256):
        adopt(source, sha256)
        raise OSError("injected failure after adoption")

    monkeypatch.setattr(h.blobs, "adopt", failed_adopt)
    with pytest.raises(OSError):
        h.files.commit_upload(OWNER, SESSION, upload)
    assert h.staging.path(upload).read_bytes() == b"hello"
    assert h.blobs.get(digest(b"hello")) == b"hello"
    h.clock.advance(24 * 60 * 60)
    assert h.files.expire_uploads() == 1
    run_maintenance(h.db, h.blobs, h.clock)
    assert h.files.read_range(OWNER, SECOND, shared.version_id, 0, None) == (b"hello", 0, 5)


def test_rollback_cleanup_rechecks_blob_committed_after_failed_transaction(h, monkeypatch):
    upload = h.stage()
    other = h.stage(node=SECOND)
    adopt, connect = h.blobs.adopt, h.db.connect
    committed = []

    def failed_adopt(source, sha256):
        adopt(source, sha256)
        monkeypatch.setattr(h.blobs, "adopt", adopt)
        raise OSError("injected failure after adoption")

    @contextmanager
    def commit_other_after_rollback():
        try:
            with connect() as conn:
                yield conn
        except OSError:
            # Another writer wins the gap between rollback and cleanup.
            monkeypatch.setattr(h.db, "connect", connect)
            committed.append(h.files.commit_upload(OWNER, SESSION, other))
            raise

    monkeypatch.setattr(h.blobs, "adopt", failed_adopt)
    monkeypatch.setattr(h.db, "connect", commit_other_after_rollback)
    with pytest.raises(OSError, match="injected failure after adoption"):
        h.files.commit_upload(OWNER, SESSION, upload)
    assert len(committed) == 1
    assert h.files.read_range(OWNER, SECOND, committed[0].version_id, 0, None) == (b"hello", 0, 5)
    assert h.staging.path(upload).read_bytes() == b"hello"
    result = h.files.commit_upload(OWNER, SESSION, upload)
    assert h.files.read_range(OWNER, NODE, result.version_id, 0, None) == (b"hello", 0, 5)
    assert h.scalar("SELECT count(*) FROM versions") == 2
    assert h.scalar("SELECT count(*) FROM blobs") == 1


def test_concurrent_same_key_starts_share_one_reservation(h):
    barrier = Barrier(2)

    def start(_):
        barrier.wait(timeout=5)
        return h.start()

    with ThreadPoolExecutor(2) as executor:
        left, right = executor.map(start, range(2))
    assert left.upload_id == right.upload_id
    assert h.scalar("SELECT count(*) FROM uploads") == 1
    assert h.staging.ids() == {left.upload_id}
    assert h.files.storage(OWNER).used_bytes == 5


def test_concurrent_commits_preserve_both_versions_and_report_previous(h):
    uploads = [h.stage(b"first"), h.stage(b"second", session=PHONE)]
    barrier = Barrier(2)

    def commit(args):
        session, upload = args
        barrier.wait(timeout=5)
        return h.files.commit_upload(OWNER, session, upload)

    with ThreadPoolExecutor(2) as executor:
        results = list(executor.map(commit, zip([SESSION, PHONE], uploads)))
    earlier = next(result for result in results if result.replaced is None)
    later = next(result for result in results if result.replaced is not None)
    assert later.replaced.version_id == earlier.version_id
    assert h.scalar("SELECT current_version_id FROM nodes WHERE id = ?", (NODE,)) == later.version_id
    assert h.scalar("SELECT count(*) FROM versions") == 2
    assert h.files.storage(OWNER).used_bytes == 11


def test_commit_rechecks_permission_after_hashing(h, monkeypatch):
    upload = h.stage()
    sha256 = h.staging.sha256

    def revoke_after_hash(upload_id):
        result = sha256(upload_id)
        monkeypatch.setattr(policy, "vault_role", lambda *args: VaultRole.VIEWER)
        return result

    monkeypatch.setattr(h.staging, "sha256", revoke_after_hash)
    with pytest.raises(NotVisible):
        h.files.commit_upload(OWNER, SESSION, upload)
    assert h.scalar("SELECT count(*) FROM versions") == 0
    assert h.staging.path(upload).read_bytes() == b"hello"


def test_expiry_waits_for_commit_and_rechecks_activity(h, monkeypatch):
    upload = h.stage()
    verifying, release, expiring = Event(), Event(), Event()
    original = h.staging.sha256

    def paused_hash(upload_id):
        verifying.set()
        assert release.wait(5)
        return original(upload_id)

    def expire():
        expiring.set()
        return h.files.expire_uploads()

    monkeypatch.setattr(h.staging, "sha256", paused_hash)
    with ThreadPoolExecutor(2) as executor:
        commit = executor.submit(h.files.commit_upload, OWNER, SESSION, upload)
        try:
            assert verifying.wait(5)
            h.clock.advance(24 * 60 * 60)
            expiry = executor.submit(expire)
            assert expiring.wait(5)
        finally:
            release.set()
        result = commit.result(timeout=5)
        assert expiry.result(timeout=5) == 0
    assert h.blobs.get(result.node.content.sha256) == b"hello"
    assert h.files.commit_upload(OWNER, SESSION, upload) == result


def test_declared_size_must_match_existing_content_and_resumed_upload(h):
    start = h.start()
    with pytest.raises(UploadMismatch):
        h.files.start_upload(OWNER, SESSION, VAULT, NODE, digest(b"hello"), 4, None, digest(f"{NODE}:{digest(b'hello')}:None".encode())[:32])
    h.files.put_piece(OWNER, SESSION, start.upload_id, 0, b"hello", digest(b"hello"))
    h.files.commit_upload(OWNER, SESSION, start.upload_id)
    with pytest.raises(UploadMismatch):
        h.files.start_upload(OWNER, SESSION, VAULT, SECOND, digest(b"hello"), 0, None, "aa" * 16)
    assert h.scalar("SELECT count(*) FROM versions") == 1


def test_deduplicated_start_completes_existing_reservation(h):
    pending = h.stage()
    h.commit(node=SECOND)
    start = h.start()
    assert start.status == "committed"
    assert h.files.commit_upload(OWNER, SESSION, pending) == start.result
    assert h.files.storage(OWNER).used_bytes == 5
    assert h.staging.ids() == set()


def test_commit_consumes_existing_reservation_when_quota_was_lowered(h):
    upload = h.stage()
    h.quota(0)
    h.files.commit_upload(OWNER, SESSION, upload)
    assert h.files.storage(OWNER).used_bytes == 5


def test_owner_scope_and_quota_follow_target_vault_not_uploading_user(h, monkeypatch):
    h.commit()
    monkeypatch.setattr(policy, "vault_role", lambda *args: VaultRole.EDITOR)
    with h.db.connect() as conn:
        conn.execute("UPDATE users SET quota_bytes = 4 WHERE id = ?", (OTHER,))
    with pytest.raises(QuotaExceeded) as error:
        h.files.start_upload(OWNER, SESSION, OTHER_VAULT, FOREIGN, digest(b"hello"), 5, None, "aa" * 16)
    assert error.value.owner_user_id == OTHER
    assert error.value.owner_display_name == "Other"


def test_deleted_and_absent_author_metadata_are_nullable(h):
    # The deleted author is a collaborator: a deleted owner's vault grants nothing (R25).
    make_share(h.db, VAULT, OTHER, "editor")
    h.commit(user=OTHER)
    before = h.files.list_versions(OWNER, NODE)[0]
    assert (before.author_display_name, before.device_name) == ("Other", "iPad")
    with h.db.connect() as conn:
        conn.execute("DELETE FROM device_sessions WHERE id = ?", (SESSION,))
        conn.execute("UPDATE users SET status = 'deleted' WHERE id = ?", (OTHER,))
    version = h.files.list_versions(OWNER, NODE)[0]
    assert version.author_display_name is None and version.device_name is None


def test_new_intent_can_deliberately_revert_to_identical_old_bytes(h):
    original = h.commit()
    winner = h.commit(b"newer", session=PHONE)
    reverted = h.start(intent="aa" * 16).result
    assert reverted.version_id not in {original.version_id, winner.version_id}
    assert reverted.node.content.seq == 3
    assert reverted.node.content.sha256 == original.node.content.sha256
    assert h.start(intent="aa" * 16).result == reverted
    assert h.scalar("SELECT count(*) FROM versions") == 3


@pytest.mark.parametrize("state", ["open", "committed", "unknown"])
def test_cancel_by_intent_never_creates_a_version_and_refuses_late_start(h, state):
    from knowledge_api.sync.files import UploadCancelled

    original = h.commit(b"A")
    winner = h.commit(b"B", session=PHONE)
    intent = "ab" * 16
    data = b"pending" if state == "open" else b"A"
    started = None if state == "unknown" else h.start(data, intent=intent)
    versions = h.scalar("SELECT count(*) FROM versions")
    current = h.scalar("SELECT current_version_id FROM nodes WHERE id = ?", (NODE,))
    for _ in range(2):
        h.files.cancel_upload_intent(OWNER, SESSION, intent)
    assert h.scalar("SELECT count(*) FROM versions") == versions
    assert h.scalar("SELECT current_version_id FROM nodes WHERE id = ?", (NODE,)) == current
    assert h.staging.ids() == set()
    assert h.scalar("SELECT count(*) FROM uploads WHERE status <> 'committed'") == 0
    assert h.files.storage(OWNER).used_bytes == 2
    if state == "committed":
        assert h.start(data, intent=intent) == started
    else:
        with pytest.raises(UploadCancelled):
            h.start(data, intent=intent)
        assert current == winner.version_id != original.version_id
    assert h.scalar("SELECT count(*) FROM versions") == versions


def test_cancel_by_intent_is_session_scoped_and_tombstones_expire_after_30_days(h):
    from knowledge_api.sync.files import UploadCancelled

    intent = "ab" * 16
    pending = h.start(intent=intent)
    h.files.cancel_upload_intent(OWNER, PHONE, intent)
    assert h.start(intent=intent).upload_id == pending.upload_id
    with pytest.raises(UploadCancelled):
        h.start(session=PHONE, intent=intent)
    h.files.cancel_upload_intent(OWNER, SESSION, intent)
    h.clock.advance(29 * 24 * 60 * 60)
    assert h.files.expire_uploads() == 0
    with pytest.raises(UploadCancelled):
        h.start(intent=intent)
    h.clock.advance(24 * 60 * 60)
    assert h.files.expire_uploads() == 2
    assert h.start(intent=intent).status == "open"
    assert h.scalar("SELECT count(*) FROM versions") == 0


def test_cancel_unknown_intent_wins_against_an_already_arriving_start(h, monkeypatch):
    from knowledge_api.sync.files import UploadCancelled

    h.commit(b"A")
    winner = h.commit(b"B", session=PHONE)
    observed, release = Event(), Event()
    original = h.files._find_upload
    first = True

    def pause_initial_lookup(conn, key):
        nonlocal first
        row = original(conn, key)
        if first:
            first = False
            observed.set()
            assert release.wait(5)
        return row

    monkeypatch.setattr(h.files, "_find_upload", pause_initial_lookup)
    with ThreadPoolExecutor(1) as executor:
        starting = executor.submit(h.start, b"A", intent="ab" * 16)
        try:
            assert observed.wait(5)
            h.files.cancel_upload_intent(OWNER, SESSION, "ab" * 16)
        finally:
            release.set()
        with pytest.raises(UploadCancelled):
            starting.result(timeout=5)
    assert h.scalar("SELECT count(*) FROM versions") == 2
    assert h.scalar("SELECT current_version_id FROM nodes WHERE id = ?", (NODE,)) == winner.version_id
    assert h.scalar("SELECT count(*) FROM uploads WHERE status <> 'committed'") == 0


def test_cancel_intent_waits_for_piece_and_prevents_a_later_commit(h, monkeypatch):
    intent = "ab" * 16
    upload = h.start(intent=intent).upload_id
    writing, release, cancelling = Event(), Event(), Event()
    original = h.staging.write

    def paused_write(*args):
        writing.set()
        assert release.wait(5)
        return original(*args)

    def cancel():
        cancelling.set()
        h.files.cancel_upload_intent(OWNER, SESSION, intent)

    monkeypatch.setattr(h.staging, "write", paused_write)
    with ThreadPoolExecutor(2) as executor:
        piece = executor.submit(h.files.put_piece, OWNER, SESSION, upload, 0, b"hello", digest(b"hello"))
        try:
            assert writing.wait(5)
            cancelled = executor.submit(cancel)
            assert cancelling.wait(5)
            assert not cancelled.done()
        finally:
            release.set()
        piece.result(timeout=5)
        cancelled.result(timeout=5)
    with pytest.raises(NotVisible):
        h.files.commit_upload(OWNER, SESSION, upload)
    assert h.scalar("SELECT count(*) FROM versions") == 0
    assert h.staging.ids() == set()
    assert h.files.storage(OWNER).used_bytes == 0


def test_file_service_is_wired_once_when_sync_is_enabled(h, tmp_path, mailer):
    from knowledge_api.app import create_app
    from tests.test_api_sync import _sync_settings

    configured = _sync_settings(h.settings, tmp_path)
    app = create_app(configured, clock=h.clock, mailer=mailer)
    assert isinstance(app.files, FileService)
    assert app.files is app.fastapi.state.files
    start = app.files.start_upload(OWNER, SESSION, VAULT, NODE, digest(b"hello"), 5, None, "aa" * 16)
    assert (configured.staging_dir / start.upload_id).is_file()


def test_file_service_is_disabled_with_sync(app):
    assert app.files is None and app.fastapi.state.files is None


def test_physical_orphan_after_adoption_crash_and_empty_trash_is_collected(h, monkeypatch):
    upload = h.stage()
    monkeypatch.setattr(h.files, "_new_version", lambda *args: os._exit(77))
    process = multiprocessing.get_context("fork").Process(
        target=h.files.commit_upload, args=(OWNER, SESSION, upload),
    )
    process.start()
    process.join(5)
    assert process.exitcode == 77
    assert h.scalar("SELECT count(*) FROM blobs") == 0
    path = h.blobs._path(digest(b"hello"))
    assert path.read_bytes() == b"hello"
    with h.db.connect() as conn:
        conn.execute("UPDATE nodes SET deleted_at = ? WHERE id = ?", (format_utc(h.clock.now()), NODE))
    assert h.tree.empty_trash(OWNER, SESSION, VAULT) == 1
    assert h.scalar("SELECT count(*) FROM uploads") == 0
    old = h.clock.now().timestamp() - 3601
    os.utime(path, (old, old))
    run_maintenance(h.db, h.blobs, h.clock, files=h.files)
    assert not path.exists()


@pytest.mark.parametrize("damage", ["missing", "short"])
@pytest.mark.parametrize("resume", ["start", "piece"])
def test_missing_or_short_staging_restarts_partial_upload(h, damage, resume):
    data = b"a" * PIECE_BYTES + b"tail"
    upload = h.start(data).upload_id
    h.files.put_piece(OWNER, SESSION, upload, 0, data[:PIECE_BYTES], digest(data[:PIECE_BYTES]))
    if damage == "missing":
        h.staging.delete(upload)
    else:
        h.staging.path(upload).write_bytes(b"short")
    if resume == "start":
        restarted = h.start(data)
        assert restarted.upload_id == upload
        assert restarted.missing == [0, 1]
    else:
        assert h.files.put_piece(OWNER, SESSION, upload, 1, b"tail", digest(b"tail")) == [0]
    restarted = h.start(data)
    for index in restarted.missing:
        piece = data[index * PIECE_BYTES:(index + 1) * PIECE_BYTES]
        h.files.put_piece(OWNER, SESSION, upload, index, piece, digest(piece))
    result = h.files.commit_upload(OWNER, SESSION, upload)
    assert h.blobs.get(result.node.content.sha256) == data


def test_file_content_seq_orders_commits_restores_and_original_receipts(h):
    upload = h.stage()
    first = h.files.commit_upload(OWNER, SESSION, upload)
    second = h.commit(b"newer", session=PHONE)
    restored = h.files.restore_version(OWNER, SESSION, NODE, first.version_id)
    assert [first.node.content.seq, second.node.content.seq, restored.content.seq] == [1, 2, 3]
    assert h.files.commit_upload(OWNER, SESSION, upload).node.content.seq == 1
    assert h.tree.get_tree(OWNER, VAULT).nodes[0].content == restored.content
    assert h.tree.feed(OWNER, VAULT, 0).events[-1].node.content == restored.content
    assert h.scalar("SELECT content_seq FROM nodes WHERE id = ?", (NODE,)) == 3


@pytest.mark.parametrize("immediate", [False, True])
def test_replayed_intent_returns_original_receipt_after_another_session_commits(h, immediate):
    if immediate:
        h.commit(node=SECOND)
        original = h.start().result
    else:
        original = h.commit()
    winner = h.commit(b"newer", session=PHONE)
    before = h.scalar("SELECT count(*) FROM versions")
    replay = h.start()
    assert replay.result == original
    assert h.scalar("SELECT count(*) FROM versions") == before
    assert h.scalar("SELECT current_version_id FROM nodes WHERE id = ?", (NODE,)) == winner.version_id


def test_committed_receipts_survive_24_hours_and_expire_after_30_days(h):
    upload = h.stage()
    result = h.files.commit_upload(OWNER, SESSION, upload)
    h.clock.advance(24 * 60 * 60)
    assert h.files.expire_uploads() == 0
    assert h.files.commit_upload(OWNER, SESSION, upload) == result
    h.clock.advance(30 * 24 * 60 * 60)
    assert h.files.expire_uploads() == 1


def test_cancel_is_session_bound_idempotent_and_releases_upload_capacity(h):
    committed_id = h.stage(b"history")
    committed = h.files.commit_upload(OWNER, SESSION, committed_id)
    for index in range(10):
        upload = h.start(str(index).encode()).upload_id
        with pytest.raises(NotVisible):
            h.files.cancel_upload(OWNER, PHONE, upload)
        assert h.staging.path(upload).exists()
        h.files.cancel_upload(OWNER, SESSION, upload)
        h.files.cancel_upload(OWNER, SESSION, upload)
        assert not h.staging.path(upload).exists()
        assert h.scalar("SELECT count(*) FROM uploads WHERE status <> 'committed'") == 0
        assert h.scalar("SELECT used_bytes FROM users WHERE id = ?", (OWNER,)) == len(b"history")
    h.files.cancel_upload(OWNER, SESSION, committed_id)
    assert h.files.commit_upload(OWNER, SESSION, committed_id) == committed
    assert h.start(b"unrelated", node=SECOND).status == "open"


def test_physical_orphan_gc_respects_grace_and_rechecks_references_under_write_lock(h, monkeypatch):
    sha = h.blobs.put(b"candidate")
    path = h.blobs._path(sha)
    now = h.clock.now().timestamp()
    os.utime(path, (now - 3599, now - 3599))
    assert run_maintenance(h.db, h.blobs, h.clock).blobs_deleted == 0
    assert path.exists()
    os.utime(path, (now - 3601, now - 3601))
    original = h.blobs.older_than

    def acquire_reference(cutoff):
        candidates = original(cutoff)
        with h.db.connect() as conn:
            conn.execute("INSERT INTO blobs VALUES (?, ?, ?)", (sha, 9, format_utc(h.clock.now())))
        return candidates

    monkeypatch.setattr(h.blobs, "older_than", acquire_reference)
    assert run_maintenance(h.db, h.blobs, h.clock).blobs_deleted == 0
    assert path.exists()
    monkeypatch.setattr(h.blobs, "older_than", original)
    with h.db.connect() as conn:
        conn.execute("DELETE FROM blobs WHERE sha256 = ?", (sha,))
    delete = h.blobs.delete

    def locked_delete(address):
        with h.db.connect() as conn:
            conn.execute("PRAGMA busy_timeout = 0")
            with pytest.raises(sqlite3.OperationalError, match="locked"):
                conn.execute("BEGIN IMMEDIATE")
        delete(address)

    monkeypatch.setattr(h.blobs, "delete", locked_delete)
    assert run_maintenance(h.db, h.blobs, h.clock).blobs_deleted == 1
    assert not path.exists()


def test_upload_intent_cannot_be_reused_for_different_content_or_node(h):
    h.start(intent="ab" * 16)
    for kwargs in ({"data": b"different"}, {"node": SECOND}, {"base": "cd" * 16}):
        with pytest.raises(UploadMismatch):
            h.start(intent="ab" * 16, **kwargs)
    assert h.scalar("SELECT count(*) FROM uploads") == 1
