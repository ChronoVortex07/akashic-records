"""Durable per-vault feed cursors and event writes."""

from __future__ import annotations

import sqlite3

from .models import FeedKind


def current_sequence(conn: sqlite3.Connection, vault_id: str) -> int:
    row = conn.execute(
        "SELECT sequence FROM vault_feed_state WHERE vault_id = ?",
        (vault_id,),
    ).fetchone()
    return 0 if row is None else int(row[0])


def write_event(
    conn: sqlite3.Connection,
    vault_id: str,
    node_id: str,
    kind: FeedKind,
    at: str,
) -> int:
    row = conn.execute(
        """UPDATE vault_feed_state
           SET sequence = sequence + 1
           WHERE vault_id = ?
           RETURNING sequence""",
        (vault_id,),
    ).fetchone()
    if row is None:
        raise RuntimeError("vault feed state is missing")
    sequence = int(row[0])
    conn.execute(
        """INSERT INTO feed_events(vault_id, seq, node_id, kind, at)
           VALUES (?, ?, ?, ?, ?)""",
        (vault_id, sequence, node_id, kind, at),
    )
    return sequence
