from __future__ import annotations

import pytest

import knowledge_api.sync.files as file_module
from knowledge_api.clock import format_utc
from knowledge_api.config import PIECE_BYTES
from knowledge_api.sync.files import UploadMismatch
from knowledge_api.sync.models import TreeOp
from tests.test_sync_files import (
    JPEG,
    NODE,
    OWNER,
    PHONE,
    SESSION,
    VAULT,
    digest,
    h,
)


def _feed_count(h) -> int:
    return h.scalar("SELECT count(*) FROM feed_events")


def _content_seq(h) -> int:
    return h.scalar("SELECT content_seq FROM nodes WHERE id = ?", (NODE,))


def _incoming(h):
    return next(
        node for node in h.tree.get_tree(OWNER, VAULT).nodes if node.id == NODE
    ).incoming


def test_tree_and_feed_describe_an_open_first_upload(h):
    data = b"still arriving"
    h.start(data)
    result, = h.tree.apply_ops(
        OWNER,
        SESSION,
        VAULT,
        [
            TreeOp(
                op_id="91" * 16,
                type="rename",
                node_id=NODE,
                name="incoming.bin",
                expected_revision=1,
            )
        ],
    )

    tree_node = next(node for node in h.tree.get_tree(OWNER, VAULT).nodes if node.id == NODE)
    feed_nodes = [event.node for event in h.tree.feed(OWNER, VAULT, 0).events]

    assert tree_node.incoming.sha256 == digest(data)
    assert result.node is not None
    assert result.node.incoming == tree_node.incoming
    assert feed_nodes
    assert all(node is not None and node.incoming == tree_node.incoming for node in feed_nodes)


def test_upload_start_announces_a_new_file(h):
    started = h.start(b"announced")

    with h.db.connect() as conn:
        event = conn.execute(
            "SELECT node_id, kind FROM feed_events ORDER BY seq"
        ).fetchall()
        upload = conn.execute(
            "SELECT announced_received, announced_at FROM uploads WHERE id = ?",
            (started.upload_id,),
        ).fetchone()

    assert [tuple(row) for row in event] == [(NODE, "node.upsert")]
    assert upload["announced_received"] == 0
    assert upload["announced_at"] is not None
    assert h.notifier.published == [(VAULT, 1)]
    assert h.notifier.rows_were_committed == [True]


def test_progress_events_are_throttled_by_time_and_fraction(h):
    size = 64 * PIECE_BYTES
    piece = b"p" * PIECE_BYTES
    started = h.files.start_upload(
        OWNER,
        SESSION,
        VAULT,
        NODE,
        "ab" * 32,
        size,
        None,
        "33" * 16,
    )
    assert _feed_count(h) == 1

    for index in range(4):
        h.files.put_piece(
            OWNER, SESSION, started.upload_id, index, piece, digest(piece)
        )
    assert _feed_count(h) == 1  # enough bytes, but not two seconds

    h.clock.advance(2)
    h.files.put_piece(
        OWNER, SESSION, started.upload_id, 4, piece, digest(piece)
    )
    assert _feed_count(h) == 2

    h.clock.advance(2)
    for index in range(5, 8):
        h.files.put_piece(
            OWNER, SESSION, started.upload_id, index, piece, digest(piece)
        )
    assert _feed_count(h) == 2  # enough time, but less than another five percent

    h.files.put_piece(
        OWNER, SESSION, started.upload_id, 8, piece, digest(piece)
    )
    assert _feed_count(h) == 3

    for index in range(9, 64):
        h.clock.advance(2)
        h.files.put_piece(
            OWNER, SESSION, started.upload_id, index, piece, digest(piece)
        )

    assert _feed_count(h) <= 20
    assert h.scalar(
        "SELECT announced_received FROM uploads WHERE id = ?", (started.upload_id,)
    ) <= size
    assert len(h.notifier.published) == _feed_count(h)
    assert all(h.notifier.rows_were_committed)


@pytest.mark.parametrize("damage", ["missing", "short"])
@pytest.mark.parametrize("resume", ["start", "piece"])
def test_staging_recovery_announces_progress_reset_after_commit(h, damage, resume):
    data = b"a" * PIECE_BYTES + b"tail"
    started = h.start(data)
    h.clock.advance(2)
    h.files.put_piece(
        OWNER,
        SESSION,
        started.upload_id,
        0,
        data[:PIECE_BYTES],
        digest(data[:PIECE_BYTES]),
    )
    assert _incoming(h).received == PIECE_BYTES
    before_events = _feed_count(h)
    before_notifications = len(h.notifier.published)

    if damage == "missing":
        h.staging.delete(started.upload_id)
    else:
        h.staging.path(started.upload_id).write_bytes(b"short")

    if resume == "start":
        restarted = h.start(data)
        assert restarted.missing == [0, 1]
        reset_received = 0
    else:
        assert h.files.put_piece(
            OWNER,
            SESSION,
            started.upload_id,
            1,
            b"tail",
            digest(b"tail"),
        ) == [0]
        reset_received = len(b"tail")

    with h.db.connect() as conn:
        baseline = conn.execute(
            """SELECT announced_received, announced_at
               FROM uploads WHERE id = ?""",
            (started.upload_id,),
        ).fetchone()
    assert _incoming(h).received == reset_received
    assert tuple(baseline) == (reset_received, format_utc(h.clock.now()))
    assert _feed_count(h) == before_events + 1
    assert len(h.notifier.published) == before_notifications + 1
    assert h.notifier.rows_were_committed[-1] is True

    h.clock.advance(2)
    h.files.put_piece(
        OWNER,
        SESSION,
        started.upload_id,
        0,
        data[:PIECE_BYTES],
        digest(data[:PIECE_BYTES]),
    )
    assert _feed_count(h) == before_events + 2
    assert h.scalar(
        "SELECT announced_received FROM uploads WHERE id = ?",
        (started.upload_id,),
    ) == reset_received + PIECE_BYTES
    assert h.notifier.rows_were_committed[-1] is True


def test_cancel_intent_and_expiry_announce_the_disappearance(h):
    def assert_two_events_since(before: int) -> None:
        with h.db.connect() as conn:
            events = conn.execute(
                "SELECT kind FROM feed_events WHERE seq > ? ORDER BY seq", (before,)
            ).fetchall()
        assert [row["kind"] for row in events] == ["node.upsert", "node.upsert"]
        node = next(
            node for node in h.tree.get_tree(OWNER, VAULT).nodes if node.id == NODE
        )
        assert node.incoming is None

    before = _feed_count(h)
    direct = h.start(b"direct cancel", intent="41" * 16)
    h.files.cancel_upload(OWNER, SESSION, direct.upload_id)
    assert_two_events_since(before)

    before = _feed_count(h)
    h.start(b"intent cancel", intent="42" * 16)
    h.files.cancel_upload_intent(OWNER, SESSION, "42" * 16)
    assert_two_events_since(before)

    before = _feed_count(h)
    mismatched = h.files.start_upload(
        OWNER,
        SESSION,
        VAULT,
        NODE,
        digest(b"right"),
        len(b"wrong"),
        None,
        "43" * 16,
    )
    h.files.put_piece(
        OWNER,
        SESSION,
        mismatched.upload_id,
        0,
        b"wrong",
        digest(b"wrong"),
    )
    with pytest.raises(UploadMismatch):
        h.files.commit_upload(OWNER, SESSION, mismatched.upload_id)
    assert_two_events_since(before)

    before = _feed_count(h)
    h.start(b"expired", intent="44" * 16)
    h.clock.advance(24 * 60 * 60)
    assert h.files.expire_uploads() == 1
    assert_two_events_since(before)

    assert len(h.notifier.published) == _feed_count(h)
    assert all(h.notifier.rows_were_committed)


def test_announcement_events_leave_content_seq_unchanged(h):
    data = b"ten-bytes!"
    started = h.start(data)
    h.clock.advance(2)
    h.files.put_piece(
        OWNER,
        SESSION,
        started.upload_id,
        0,
        data,
        digest(data),
    )
    assert h.files.put_content_thumbnail(
        OWNER, SESSION, NODE, digest(data), JPEG, "image/jpeg"
    ) is True
    h.files.cancel_upload(OWNER, SESSION, started.upload_id)

    assert _feed_count(h) == 4
    assert _content_seq(h) == 0


def test_multi_upload_piece_and_resume_announce_selected_sha_changes(h):
    first_data = b"first upload"
    second_data = b"second upload"
    first = h.start(first_data, session=SESSION, intent="51" * 16)
    h.clock.advance(1)
    second = h.start(second_data, session=PHONE, intent="52" * 16)
    assert _incoming(h).sha256 == digest(second_data)
    with h.db.connect() as conn:
        conn.execute(
            "UPDATE uploads SET announced_at = ? WHERE id = ?",
            (format_utc(h.clock.now()), first.upload_id),
        )

    h.clock.advance(1)
    h.files.put_piece(
        OWNER,
        SESSION,
        first.upload_id,
        0,
        first_data,
        digest(first_data),
    )
    assert _feed_count(h) == 3
    assert _incoming(h).sha256 == digest(first_data)

    h.clock.advance(1)
    resumed = h.start(second_data, session=PHONE, intent="52" * 16)
    assert resumed.upload_id == second.upload_id
    assert _feed_count(h) == 4
    assert _incoming(h).sha256 == digest(second_data)


def test_multi_upload_same_sha_selection_change_is_announced(h):
    data = b"shared content"
    first = h.start(data, session=SESSION, intent="60" * 16)
    h.clock.advance(1)
    h.start(data, session=PHONE, intent="61" * 16)
    assert _incoming(h).device_name == "Android"
    with h.db.connect() as conn:
        conn.execute(
            "UPDATE uploads SET announced_at = ? WHERE id = ?",
            (format_utc(h.clock.now()), first.upload_id),
        )

    h.clock.advance(1)
    h.files.put_piece(
        OWNER, SESSION, first.upload_id, 0, data, digest(data)
    )

    assert _incoming(h).device_name == "iPad"
    assert _feed_count(h) == 3


def test_multi_upload_start_does_not_announce_an_unchanged_selection(h, monkeypatch):
    upload_ids = iter(["00" * 16, "11" * 16])
    monkeypatch.setattr(file_module.secrets, "token_hex", lambda _: next(upload_ids))

    first = h.start(b"selected", session=SESSION, intent="53" * 16)
    second = h.start(b"not selected", session=PHONE, intent="54" * 16)

    assert first.upload_id < second.upload_id
    assert _incoming(h).sha256 == digest(b"selected")
    assert _feed_count(h) == 1


def test_multi_upload_progress_for_a_nonselected_upload_is_not_announced(h, monkeypatch):
    upload_ids = iter(["00" * 16, "11" * 16])
    monkeypatch.setattr(file_module.secrets, "token_hex", lambda _: next(upload_ids))
    h.start(b"selected", session=SESSION, intent="55" * 16)
    other = h.start(b"not selected", session=PHONE, intent="56" * 16)
    with h.db.connect() as conn:
        conn.execute(
            "UPDATE uploads SET announced_at = NULL WHERE id = ?",
            (other.upload_id,),
        )
    before = _feed_count(h)

    h.files.put_piece(
        OWNER,
        PHONE,
        other.upload_id,
        0,
        b"not selected",
        digest(b"not selected"),
    )

    assert _incoming(h).sha256 == digest(b"selected")
    assert _feed_count(h) == before


def test_multi_upload_commit_announces_selection_then_disappearance(h):
    first_data = b"first complete"
    second_data = b"second complete"
    first = h.start(first_data, session=SESSION, intent="57" * 16)
    h.files.put_piece(
        OWNER, SESSION, first.upload_id, 0, first_data, digest(first_data)
    )
    h.clock.advance(1)
    second = h.start(second_data, session=PHONE, intent="58" * 16)
    h.files.put_piece(
        OWNER, PHONE, second.upload_id, 0, second_data, digest(second_data)
    )
    h.clock.advance(1)
    h.start(first_data, session=SESSION, intent="57" * 16)
    assert _incoming(h).sha256 == digest(first_data)
    before = _feed_count(h)

    h.clock.advance(1)
    result = h.files.commit_upload(OWNER, PHONE, second.upload_id)

    assert result.node.content.sha256 == digest(second_data)
    assert _incoming(h) is None
    assert _feed_count(h) == before + 2


def test_multi_upload_nonselected_cancel_and_expiry_do_not_announce(h):
    old = h.start(b"old", session=SESSION, intent="59" * 16)
    h.clock.advance(60 * 60)
    h.start(b"selected", session=PHONE, intent="5a" * 16)
    before_cancel = _feed_count(h)

    h.files.cancel_upload(OWNER, SESSION, old.upload_id)

    assert _incoming(h).sha256 == digest(b"selected")
    assert _feed_count(h) == before_cancel

    h.start(b"old again", session=SESSION, intent="5b" * 16)
    h.clock.advance(1)
    h.start(b"selected again", session=PHONE, intent="5c" * 16)
    h.clock.advance(24 * 60 * 60 - 1)
    before_expiry = _feed_count(h)

    assert h.files.expire_uploads() == 2
    assert _incoming(h).sha256 == digest(b"selected again")
    assert _feed_count(h) == before_expiry


def test_multi_upload_thumbnail_for_nonselected_upload_does_not_announce(h, monkeypatch):
    upload_ids = iter(["00" * 16, "11" * 16])
    monkeypatch.setattr(file_module.secrets, "token_hex", lambda _: next(upload_ids))
    h.start(b"selected", session=SESSION, intent="5d" * 16)
    h.start(b"not selected", session=PHONE, intent="5e" * 16)
    before = _feed_count(h)

    assert h.files.put_content_thumbnail(
        OWNER,
        PHONE,
        NODE,
        digest(b"not selected"),
        JPEG,
        "image/jpeg",
    ) is True

    assert _incoming(h).sha256 == digest(b"selected")
    assert _feed_count(h) == before
