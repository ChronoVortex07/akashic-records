from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass
from pathlib import Path

import pytest
from pycrdt import Doc, Text

from knowledge_api.clock import format_utc
from knowledge_api.db import Database
from knowledge_api.sync.blobs import LocalBlobStore
from knowledge_api.sync import quota
from knowledge_api.sync.documents import (
    DocumentService,
    Editor,
    InvalidDocument,
)
from knowledge_api.sync.policy import NotVisible
from tests.conftest import FakeClock, make_share


OWNER_ID = "01" * 16
OTHER_USER_ID = "02" * 16
VAULT_ID = "10" * 16
OTHER_VAULT_ID = "20" * 16
NOTE_ID = "30" * 16
TRASHED_NOTE_ID = "31" * 16
OTHER_NOTE_ID = "32" * 16
FOLDER_ID = "33" * 16
SESSION_ID = "40" * 16


def client_doc(_node_id: str, text: str) -> bytes:
    """Build a complete client state without depending on service internals."""

    doc = Doc()
    content = doc.get("content", type=Text)
    content += text
    return bytes(doc.get_update())


def extend(state: bytes, suffix: str) -> bytes:
    """Build a later complete state from the same Yjs history."""

    doc = Doc()
    doc.apply_update(state)
    content = doc.get("content", type=Text)
    content += suffix
    return bytes(doc.get_update())


@dataclass
class RecordingNotifier:
    database: Database
    published: list[tuple[str, int]]
    rows_were_committed: list[bool]

    def publish(self, vault_id: str, seq: int) -> None:
        with self.database.connect() as conn:
            row = conn.execute(
                "SELECT 1 FROM feed_events WHERE vault_id = ? AND seq = ?",
                (vault_id, seq),
            ).fetchone()
        self.published.append((vault_id, seq))
        self.rows_were_committed.append(row is not None)


def _insert_user(
    database: Database,
    clock: FakeClock,
    user_id: str,
    email: str,
    display_name: str,
    *,
    role: str,
) -> None:
    now = format_utc(clock.now())
    with database.connect() as conn:
        conn.execute(
            """INSERT INTO users
               (id, email, display_name, role, status, plan, quota_bytes,
                used_bytes, created_at, updated_at)
               VALUES (?, ?, ?, ?, 'active', 'default', 4096, 0, ?, ?)""",
            (user_id, email, display_name, role, now, now),
        )


def _insert_vault(
    database: Database,
    clock: FakeClock,
    vault_id: str,
    owner_id: str,
) -> None:
    now = format_utc(clock.now())
    with database.connect() as conn:
        conn.execute(
            """INSERT INTO vaults(id, owner_id, name, created_at, updated_at)
               VALUES (?, ?, 'Personal', ?, ?)""",
            (vault_id, owner_id, now, now),
        )


def _insert_node(
    database: Database,
    clock: FakeClock,
    node_id: str,
    vault_id: str,
    *,
    kind: str = "note",
    deleted: bool = False,
) -> None:
    now = format_utc(clock.now())
    with database.connect() as conn:
        conn.execute(
            """INSERT INTO nodes
               (id, vault_id, name, name_key, kind, created_at, updated_at,
                deleted_at, purge_after)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (
                node_id,
                vault_id,
                f"{node_id}.md",
                f"{node_id}.md",
                kind,
                now,
                now,
                now if deleted else None,
                now if deleted else None,
            ),
        )
        if kind == "note":
            conn.execute(
                """INSERT INTO documents(node_id, state, updated_at)
                   VALUES (?, ?, ?)""",
                (node_id, bytes(Doc().get_update()), now),
            )


@pytest.fixture
def owner(database: Database, clock: FakeClock) -> str:
    _insert_user(
        database,
        clock,
        OWNER_ID,
        "owner@example.com",
        "Owner",
        role="owner",
    )
    _insert_vault(database, clock, VAULT_ID, OWNER_ID)
    return OWNER_ID


@pytest.fixture
def note(database: Database, clock: FakeClock, owner: str) -> str:
    _insert_node(database, clock, NOTE_ID, VAULT_ID)
    return NOTE_ID


@pytest.fixture
def trashed_note(database: Database, clock: FakeClock, owner: str) -> str:
    _insert_node(database, clock, TRASHED_NOTE_ID, VAULT_ID, deleted=True)
    return TRASHED_NOTE_ID


@pytest.fixture
def other_users_note(database: Database, clock: FakeClock) -> str:
    _insert_user(
        database,
        clock,
        OTHER_USER_ID,
        "other@example.com",
        "Other",
        role="member",
    )
    _insert_vault(database, clock, OTHER_VAULT_ID, OTHER_USER_ID)
    _insert_node(database, clock, OTHER_NOTE_ID, OTHER_VAULT_ID)
    return OTHER_NOTE_ID


@pytest.fixture
def notifier(database: Database) -> RecordingNotifier:
    return RecordingNotifier(database, [], [])


@pytest.fixture
def docs(
    database: Database,
    tmp_path: Path,
    clock: FakeClock,
    notifier: RecordingNotifier,
) -> DocumentService:
    return DocumentService(
        database,
        LocalBlobStore(tmp_path / "blobs"),
        clock,
        notifier,
    )


@pytest.fixture
def editor(owner: str) -> Editor:
    return Editor(OWNER_ID, SESSION_ID)


def test_snapshot_recomputes_usage_in_its_transaction(database, docs, note, editor):
    docs.store(note, client_doc(note, "snapshot bytes"), [editor])
    with database.connect() as conn:
        stored = conn.execute("SELECT used_bytes FROM users WHERE id = ?", (OWNER_ID,)).fetchone()[0]
        assert stored == quota.recompute(conn, OWNER_ID)
        assert stored > len("snapshot bytes")


def test_restore_recomputes_usage_in_its_transaction(database, docs, note, editor):
    docs.store(note, client_doc(note, "before"), [editor])
    with database.connect() as conn:
        docs.record_restore(conn, note, "before", "restored bytes", author_user_id=OWNER_ID, session_id=SESSION_ID)
        stored = conn.execute("SELECT used_bytes FROM users WHERE id = ?", (OWNER_ID,)).fetchone()[0]
        assert stored == quota.recompute(conn, OWNER_ID)


def test_flagged_store_and_finalize_restore_keep_each_distinct_preimage_once(database, docs, note, editor):
    state = client_doc(note, "flushed")
    docs.store(note, state, [editor])
    with database.connect() as conn:
        before_id = docs.record_before_restore(conn, note, "flushed", author_user_id=OWNER_ID, session_id=SESSION_ID)
    edited = extend(state, " edited")
    docs.store(note, edited, [editor], snapshot="before-restore")
    docs.store(note, extend(edited, " again"), [editor], snapshot="before-restore")
    with database.connect() as conn:
        docs.finalize_restore(conn, note, "flushed", "flushed edited again", "restored",
                              before_version_id=before_id,
                              author_user_id=OWNER_ID, session_id=SESSION_ID)
        rows = conn.execute("SELECT reason, sha256 FROM versions WHERE reason <> 'interval' ORDER BY rowid").fetchall()
    assert [(r[0], docs._blobs.get(r[1]).decode()) for r in rows] == [
        ("before-restore", "flushed"), ("before-restore", "flushed edited"),
        ("before-restore", "flushed edited again"), ("restored", "restored"),
    ]


def test_live_note_never_stored_loads_as_empty_state(
    docs: DocumentService,
    note: str,
) -> None:
    assert docs.load(note) == b""


def test_store_merges_so_a_stale_state_cannot_drop_content(
    docs: DocumentService,
    note: str,
    editor: Editor,
) -> None:
    a = client_doc(note, "hello")
    b = extend(a, " world")

    assert docs.store(note, b, [editor]) is True
    assert docs.store(note, a, [editor]) is True

    assert docs.current_text(note) == "hello world"


def test_concurrent_states_from_two_clients_merge(
    docs: DocumentService,
    note: str,
    editor: Editor,
) -> None:
    common = client_doc(note, "root")
    left = extend(common, " left")
    right = extend(common, " right")

    docs.store(note, left, [editor])
    docs.store(note, right, [editor])

    assert docs.current_text(note) in {"root left right", "root right left"}


def test_delayed_store_after_trash_is_present_when_note_is_restored(
    docs: DocumentService,
    database: Database,
    clock: FakeClock,
    owner: str,
    note: str,
    editor: Editor,
) -> None:
    # The relay accepted this state while the note was live, but its debounced
    # Python store does not arrive until after the tree operation trashes it.
    accepted_state = client_doc(note, "accepted before trash")
    now = format_utc(clock.now())
    with database.connect() as connection:
        connection.execute(
            """UPDATE nodes SET deleted_at = ?, purge_after = ? WHERE id = ?""",
            (now, now, note),
        )

    assert docs.store(note, accepted_state, [editor]) is True
    assert docs.load(note) is None
    with database.connect() as connection:
        connection.execute(
            """UPDATE nodes
               SET deleted_at = NULL, purge_after = NULL
               WHERE id = ?""",
            (note,),
        )
    assert docs.current_text(note) == "accepted before trash"


def test_store_refuses_folder_or_unknown_node(
    docs: DocumentService,
    database: Database,
    clock: FakeClock,
    owner: str,
    editor: Editor,
) -> None:
    _insert_node(database, clock, FOLDER_ID, VAULT_ID, kind="folder")
    state = client_doc(NOTE_ID, "secret")

    assert docs.store(FOLDER_ID, state, [editor]) is False
    assert docs.store("ff" * 16, state, [editor]) is False
    assert docs.load(FOLDER_ID) is None
    assert docs.load("ff" * 16) is None


def test_malformed_state_raises_and_keeps_previous_state(
    docs: DocumentService,
    database: Database,
    note: str,
    editor: Editor,
) -> None:
    docs.store(note, client_doc(note, "safe"), [editor])
    before = docs.load(note)
    with database.connect() as conn:
        counts_before = tuple(
            conn.execute(
                "SELECT (SELECT count(*) FROM feed_events),"
                "       (SELECT count(*) FROM versions)"
            ).fetchone()
        )

    with pytest.raises(InvalidDocument):
        docs.store(note, b"not a Yjs update", [editor])

    assert docs.load(note) == before
    assert docs.current_text(note) == "safe"
    with database.connect() as conn:
        counts_after = tuple(
            conn.execute(
                "SELECT (SELECT count(*) FROM feed_events),"
                "       (SELECT count(*) FROM versions)"
            ).fetchone()
        )
    assert counts_after == counts_before


def test_content_change_writes_one_feed_row_and_publishes_after_commit(
    docs: DocumentService,
    database: Database,
    notifier: RecordingNotifier,
    note: str,
    editor: Editor,
) -> None:
    docs.store(note, client_doc(note, "hello"), [editor])

    with database.connect() as conn:
        rows = conn.execute(
            "SELECT seq, vault_id, node_id, kind FROM feed_events"
        ).fetchall()
    assert [tuple(row) for row in rows] == [
        (rows[0]["seq"], VAULT_ID, note, "note.content")
    ]
    assert notifier.published == [(VAULT_ID, rows[0]["seq"])]
    assert notifier.rows_were_committed == [True]


def test_unchanged_text_writes_no_feed_row_or_notification(
    docs: DocumentService,
    database: Database,
    notifier: RecordingNotifier,
    note: str,
    editor: Editor,
) -> None:
    state = client_doc(note, "hello")
    docs.store(note, state, [editor])
    with database.connect() as conn:
        feed_count = conn.execute("SELECT count(*) FROM feed_events").fetchone()[0]
    publish_count = len(notifier.published)

    docs.store(note, state, [editor])

    with database.connect() as conn:
        assert conn.execute("SELECT count(*) FROM feed_events").fetchone()[0] == feed_count
    assert len(notifier.published) == publish_count


def test_changed_text_records_editors_until_the_next_snapshot(
    docs: DocumentService,
    database: Database,
    clock: FakeClock,
    note: str,
) -> None:
    now = format_utc(clock.now())
    with database.connect() as conn:
        conn.execute(
            "UPDATE documents SET last_snapshot_at = ? WHERE node_id = ?",
            (now, note),
        )
    editors = [
        Editor(OWNER_ID, SESSION_ID),
        Editor(OTHER_USER_ID, "41" * 16),
    ]

    docs.store(note, client_doc(note, "hello"), editors)

    with database.connect() as conn:
        encoded = conn.execute(
            "SELECT pending_editors_json FROM documents WHERE node_id = ?",
            (note,),
        ).fetchone()[0]
    assert json.loads(encoded) == [
        {"session_id": SESSION_ID, "user_id": OWNER_ID},
        {"session_id": "41" * 16, "user_id": OTHER_USER_ID},
    ]


def test_interval_snapshot_at_most_every_600_seconds(
    docs: DocumentService,
    database: Database,
    clock: FakeClock,
    note: str,
    editor: Editor,
) -> None:
    first = client_doc(note, "one")
    docs.store(note, first, [editor])

    clock.advance(600)
    second = extend(first, " two")
    docs.store(note, second, [editor])
    with database.connect() as conn:
        assert conn.execute("SELECT count(*) FROM versions").fetchone()[0] == 1

    clock.advance(1)
    docs.store(note, extend(second, " three"), [editor])

    with database.connect() as conn:
        rows = conn.execute(
            "SELECT reason, created_at FROM versions ORDER BY created_at"
        ).fetchall()
    assert [row["reason"] for row in rows] == ["interval", "interval"]
    assert rows[1]["created_at"] == format_utc(clock.now())


def test_snapshot_skips_text_equal_to_the_last_snapshot(
    docs: DocumentService,
    database: Database,
    note: str,
    editor: Editor,
) -> None:
    docs.store(note, client_doc(note, "same"), [editor])
    with database.connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        version_id = docs.snapshot(conn, note, "idle")

    assert version_id is None
    with database.connect() as conn:
        assert conn.execute("SELECT count(*) FROM versions").fetchone()[0] == 1


def test_forced_snapshot_records_duplicate_version_and_reuses_blob(
    docs: DocumentService,
    database: Database,
    tmp_path: Path,
    note: str,
    editor: Editor,
) -> None:
    docs.store(note, client_doc(note, "same"), [editor])
    with database.connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        version_id = docs.snapshot(conn, note, "before-restore", force=True)

    assert version_id is not None
    with database.connect() as conn:
        assert conn.execute("SELECT count(*) FROM versions").fetchone()[0] == 2
        assert conn.execute("SELECT count(*) FROM blobs").fetchone()[0] == 1
    files = [
        path for path in (tmp_path / "blobs").rglob("*") if path.is_file()
    ]
    assert len(files) == 1


def test_before_restore_store_skips_duplicate_newest_before_restore(
    docs: DocumentService,
    database: Database,
    note: str,
    editor: Editor,
) -> None:
    state = client_doc(note, "same pre-restore text")

    assert docs.store(note, state, [editor], snapshot="before-restore") is True
    assert docs.store(note, state, [editor], snapshot="before-restore") is True

    with database.connect() as conn:
        rows = conn.execute(
            """SELECT reason, sha256 FROM versions
               WHERE node_id = ? ORDER BY rowid""",
            (note,),
        ).fetchall()
    assert [(row["reason"], row["sha256"]) for row in rows] == [
        ("before-restore", hashlib.sha256(b"same pre-restore text").hexdigest())
    ]


@pytest.mark.parametrize(
    "reason",
    ["idle", "interval", "before-restore", "restored"],
)
def test_snapshot_accepts_every_pinned_reason(
    docs: DocumentService,
    database: Database,
    note: str,
    reason: str,
) -> None:
    with database.connect() as conn:
        conn.execute(
            "UPDATE documents SET state = ?, changed_at = ? WHERE node_id = ?",
            (
                client_doc(note, reason),
                "2026-01-01T00:00:00Z",
                note,
            ),
        )
        version_id = docs.snapshot(
            conn,
            note,
            reason,
            author_user_id=OWNER_ID,
            session_id=SESSION_ID,
        )

    assert version_id is not None
    with database.connect() as conn:
        row = conn.execute(
            "SELECT reason, author_user_id, device_session_id FROM versions"
        ).fetchone()
    assert tuple(row) == (reason, OWNER_ID, SESSION_ID)


def test_versions_return_text_author_and_newest_first(
    docs: DocumentService,
    clock: FakeClock,
    owner: str,
    note: str,
    editor: Editor,
) -> None:
    first = client_doc(note, "one")
    docs.store(note, first, [editor])
    clock.advance(601)
    docs.store(note, extend(first, " two"), [editor])

    versions = docs.list_versions(owner, note)

    assert [version.reason for version in versions] == ["interval", "interval"]
    assert [version.author_display_name for version in versions] == ["Owner", "Owner"]
    assert versions[0].size == len("one two".encode())
    assert docs.version_text(owner, note, versions[0].id) == "one two"
    assert docs.version_text(owner, note, versions[1].id) == "one"


def test_deleted_or_absent_version_author_has_no_display_name(
    docs: DocumentService,
    database: Database,
    clock: FakeClock,
    owner: str,
    note: str,
) -> None:
    # The deleted author is a collaborator: a deleted owner's vault grants nothing (R25).
    _insert_user(database, clock, OTHER_USER_ID, "other@example.com", "Other", role="member")
    make_share(database, VAULT_ID, OTHER_USER_ID, "editor")
    docs.store(note, client_doc(note, "hello"), [Editor(OTHER_USER_ID, SESSION_ID)])
    assert [version.author_display_name for version in docs.list_versions(owner, note)] == ["Other"]
    with database.connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        conn.execute(
            "UPDATE documents SET state = ? WHERE node_id = ?",
            (client_doc(note, "no author"), note),
        )
        version_without_author = docs.snapshot(conn, note, "idle")
        conn.execute("UPDATE users SET status = 'deleted' WHERE id = ?", (OTHER_USER_ID,))

    assert version_without_author is not None
    versions = docs.list_versions(owner, note)
    assert len(versions) == 2
    assert all(version.author_display_name is None for version in versions)


def test_versions_of_another_users_note_are_not_visible(
    docs: DocumentService,
    database: Database,
    owner: str,
    other_users_note: str,
) -> None:
    with database.connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        version_id = docs.snapshot(conn, other_users_note, "idle")
    assert version_id is not None

    with pytest.raises(NotVisible):
        docs.list_versions(owner, other_users_note)
    with pytest.raises(NotVisible):
        docs.version_text(owner, other_users_note, version_id)
    with pytest.raises(NotVisible):
        docs.list_versions(owner, "ff" * 16)


def test_version_id_from_another_note_is_concealed(
    docs: DocumentService,
    database: Database,
    owner: str,
    note: str,
    other_users_note: str,
) -> None:
    with database.connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        version_id = docs.snapshot(conn, other_users_note, "idle")
    assert version_id is not None

    with pytest.raises(NotVisible):
        docs.version_text(owner, note, version_id)
