from __future__ import annotations

import pytest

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
