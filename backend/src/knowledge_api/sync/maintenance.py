"""Periodic retention and garbage-collection work for synchronized notes."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import timedelta

from knowledge_api.clock import Clock, format_utc
from knowledge_api.db import Database

from .blobs import BlobStore
from .documents import DocumentService


@dataclass(frozen=True)
class MaintenanceReport:
    idle_snapshots: int
    versions_deleted: int
    nodes_purged: int
    blobs_deleted: int
    tree_ops_deleted: int
    feed_events_deleted: int


@dataclass(frozen=True)
class _NullNotifier:
    def publish(self, vault_id: str, seq: int) -> None:
        pass


def run_maintenance(
    db: Database,
    blobs: BlobStore,
    clock: Clock,
) -> MaintenanceReport:
    """Run every maintenance stage in order, one transaction per stage."""

    now_value = clock.now()
    now = format_utc(now_value)
    documents = DocumentService(db, blobs, clock, _NullNotifier())

    idle_snapshots = 0
    idle_cutoff = format_utc(now_value - timedelta(seconds=120))
    with db.connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        rows = conn.execute(
            """SELECT node_id FROM documents
               WHERE changed_at IS NOT NULL AND changed_at <= ?
                 AND (last_snapshot_at IS NULL OR changed_at > last_snapshot_at)
               ORDER BY node_id""",
            (idle_cutoff,),
        ).fetchall()
        for row in rows:
            if documents.snapshot(conn, row["node_id"], "idle") is not None:
                idle_snapshots += 1

    cutoff_30_days = format_utc(now_value - timedelta(days=30))
    cutoff_365_days = format_utc(now_value - timedelta(days=365))
    with db.connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        versions_deleted = conn.execute(
            "DELETE FROM versions WHERE created_at < ?",
            (cutoff_365_days,),
        ).rowcount
        versions_deleted += conn.execute(
            """DELETE FROM versions
               WHERE id IN (
                   SELECT id FROM (
                       SELECT id,
                              row_number() OVER (
                                  PARTITION BY node_id, date(created_at)
                                  ORDER BY created_at DESC, id DESC
                              ) AS daily_rank
                       FROM versions
                       WHERE created_at < ? AND created_at >= ?
                   ) AS daily_versions
                   WHERE daily_rank > 1
               )""",
            (cutoff_30_days, cutoff_365_days),
        ).rowcount

    with db.connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        nodes_purged = conn.execute(
            """DELETE FROM nodes
               WHERE deleted_at IS NOT NULL AND purge_after <= ?""",
            (now,),
        ).rowcount

    with db.connect() as conn:
        rows = conn.execute(
            """SELECT b.sha256 FROM blobs AS b
               WHERE NOT EXISTS (
                   SELECT 1 FROM versions AS v WHERE v.sha256 = b.sha256
               )
               ORDER BY b.sha256"""
        ).fetchall()

    blobs_deleted = 0
    for row in rows:
        sha256 = row["sha256"]
        deleted = False
        delete_failed = False
        with db.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            candidate = conn.execute(
                """SELECT 1 FROM blobs AS b
                   WHERE b.sha256 = ? AND NOT EXISTS (
                       SELECT 1 FROM versions AS v WHERE v.sha256 = b.sha256
                   )""",
                (sha256,),
            ).fetchone()
            if candidate is None:
                continue
            try:
                blobs.delete(sha256)
            except Exception:
                conn.rollback()
                delete_failed = True
            if not delete_failed:
                deleted = bool(
                    conn.execute(
                        "DELETE FROM blobs WHERE sha256 = ?",
                        (sha256,),
                    ).rowcount
                )
        if deleted:
            blobs_deleted += 1

    tree_ops_cutoff = format_utc(now_value - timedelta(days=7))
    with db.connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        tree_ops_deleted = conn.execute(
            "DELETE FROM tree_ops WHERE created_at < ?",
            (tree_ops_cutoff,),
        ).rowcount

    feed_cutoff = format_utc(now_value - timedelta(days=30))
    with db.connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        conn.execute(
            """INSERT INTO vault_feed_state
               (vault_id, sequence, prune_watermark)
               SELECT vault_id, max(seq), max(seq)
               FROM feed_events
               WHERE at < ?
               GROUP BY vault_id
               ON CONFLICT(vault_id) DO UPDATE SET
                   sequence = max(sequence, excluded.sequence),
                   prune_watermark = max(
                       prune_watermark, excluded.prune_watermark
                   )""",
            (feed_cutoff,),
        )
        feed_events_deleted = conn.execute(
            "DELETE FROM feed_events WHERE at < ?",
            (feed_cutoff,),
        ).rowcount

    return MaintenanceReport(
        idle_snapshots=idle_snapshots,
        versions_deleted=versions_deleted,
        nodes_purged=nodes_purged,
        blobs_deleted=blobs_deleted,
        tree_ops_deleted=tree_ops_deleted,
        feed_events_deleted=feed_events_deleted,
    )
