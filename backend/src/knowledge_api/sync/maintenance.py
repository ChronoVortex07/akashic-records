"""Periodic retention and garbage-collection work for synchronized notes."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import timedelta

from knowledge_api.audit import AuditLog
from knowledge_api.clock import Clock, format_utc
from knowledge_api.db import Database

from . import quota
from .blobs import BlobStore
from .documents import DocumentService
from .files import FileService
from .shares import ShareService
from .roots import purge_roots


@dataclass(frozen=True)
class MaintenanceReport:
    idle_snapshots: int
    versions_deleted: int
    nodes_purged: int
    roots_purged: int
    blobs_deleted: int
    tree_ops_deleted: int
    feed_events_deleted: int
    account_feed_events_deleted: int
    uploads_expired: int
    staging_orphans_deleted: int
    owners_recomputed: int
    invitations_expired: int


@dataclass(frozen=True)
class _NullNotifier:
    def publish(self, vault_id: str, seq: int) -> None:
        pass


def run_maintenance(
    db: Database,
    blobs: BlobStore,
    clock: Clock,
    files: FileService | None = None,
    shares: ShareService | None = None,
) -> MaintenanceReport:
    """Run every maintenance stage in order, one transaction per stage."""

    now_value = clock.now()
    now = format_utc(now_value)
    documents = DocumentService(db, blobs, clock, _NullNotifier())
    shares = shares or ShareService(db, AuditLog(db, clock), clock)
    invitations_expired = shares.expire(now_value)

    uploads_expired = 0
    staging_orphans_deleted = 0
    if files is not None:
        uploads_expired = files.expire_uploads()
        staging_orphans_deleted = files.delete_orphan_staging()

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
        retention_owners = conn.execute(
            """SELECT DISTINCT vault.owner_id FROM versions AS version
               JOIN nodes AS node ON node.id = version.node_id
               JOIN vaults AS vault ON vault.id = node.vault_id
               WHERE version.kind = 'text' AND version.created_at < ?""",
            (cutoff_30_days,),
        ).fetchall()
        versions_deleted = conn.execute(
            "DELETE FROM versions WHERE kind = 'text' AND created_at < ?",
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
                       WHERE kind = 'text'
                         AND created_at < ? AND created_at >= ?
                   ) AS daily_versions
                   WHERE daily_rank > 1
               )""",
            (cutoff_30_days, cutoff_365_days),
        ).rowcount
        for row in retention_owners:
            quota.recompute(conn, row["owner_id"])

    with db.connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        affected_owners = conn.execute(
            """SELECT DISTINCT v.owner_id
               FROM nodes AS n
               JOIN vaults AS v ON v.id = n.vault_id
               WHERE n.deleted_at IS NOT NULL AND n.purge_after <= ?
               ORDER BY v.owner_id""",
            (now,),
        ).fetchall()
        conn.execute(
            """DELETE FROM split_intents WHERE node_id IN (
               SELECT id FROM nodes WHERE deleted_at IS NOT NULL AND purge_after <= ?
            )""", (now,),
        )
        nodes_purged = conn.execute(
            """DELETE FROM nodes
               WHERE deleted_at IS NOT NULL AND purge_after <= ?""",
            (now,),
        ).rowcount
        for row in affected_owners:
            quota.recompute(conn, row["owner_id"])

    with db.connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        root_owners = conn.execute(
            """SELECT DISTINCT owner_id
               FROM vaults
               WHERE deleted_at IS NOT NULL AND purge_after <= ?
               ORDER BY owner_id""",
            (now,),
        ).fetchall()
        expired_roots = [row["id"] for row in conn.execute(
            "SELECT id FROM vaults WHERE deleted_at IS NOT NULL AND purge_after <= ?", (now,),
        )]
        roots_purged = purge_roots(conn, expired_roots)
        for row in root_owners:
            quota.recompute(conn, row["owner_id"])

    with db.connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        conn.execute(
            """DELETE FROM thumbnails
               WHERE NOT EXISTS (
                   SELECT 1 FROM versions AS v
                   WHERE v.node_id = thumbnails.node_id
                     AND v.kind = 'file'
                     AND v.sha256 = thumbnails.content_sha256
               )
                 AND NOT EXISTS (
                   SELECT 1 FROM uploads AS u
                   WHERE u.node_id = thumbnails.node_id
                     AND u.sha256 = thumbnails.content_sha256
                     AND u.status IN ('open', 'committing')
               )"""
        )

    with db.connect() as conn:
        rows = conn.execute(
            """SELECT b.sha256 FROM blobs AS b
               WHERE NOT EXISTS (
                   SELECT 1 FROM versions AS v WHERE v.sha256 = b.sha256
               )
                 AND NOT EXISTS (
                   SELECT 1 FROM thumbnails AS t WHERE t.sha256 = b.sha256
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
                   ) AND NOT EXISTS (
                       SELECT 1 FROM thumbnails AS t WHERE t.sha256 = b.sha256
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

    # Process death can leave adopted bytes without metadata; node deletion may
    # then cascade away the upload that owned cleanup. Only scan blob addresses,
    # never staging, and give recent writes a full hour before considering them.
    orphan_cutoff = (now_value - timedelta(hours=1)).timestamp()
    for sha256 in blobs.older_than(orphan_cutoff):
        with db.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            tracked = conn.execute(
                """SELECT 1 FROM blobs WHERE sha256 = ?
                   UNION ALL SELECT 1 FROM versions WHERE sha256 = ?
                   UNION ALL SELECT 1 FROM thumbnails WHERE sha256 = ? LIMIT 1""",
                (sha256, sha256, sha256),
            ).fetchone()
            if tracked is not None:
                continue
            try:
                if blobs.mtime(sha256) >= orphan_cutoff:
                    continue
                blobs.delete(sha256)
            except OSError:
                continue
            blobs_deleted += 1

    with db.connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        owner_rows = conn.execute(
            "SELECT id FROM users ORDER BY id"
        ).fetchall()
        for row in owner_rows:
            quota.recompute(conn, row["id"])
        owners_recomputed = len(owner_rows)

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
        conn.execute(
            """INSERT INTO account_feed_state
               (user_id, sequence, prune_watermark)
               SELECT user_id, max(seq), max(seq)
               FROM account_feed_events
               WHERE at < ?
               GROUP BY user_id
               ON CONFLICT(user_id) DO UPDATE SET
                   sequence = max(sequence, excluded.sequence),
                   prune_watermark = max(
                       prune_watermark, excluded.prune_watermark
                   )""",
            (feed_cutoff,),
        )
        account_feed_events_deleted = conn.execute(
            "DELETE FROM account_feed_events WHERE at < ?",
            (feed_cutoff,),
        ).rowcount

    return MaintenanceReport(
        idle_snapshots=idle_snapshots,
        versions_deleted=versions_deleted,
        nodes_purged=nodes_purged,
        roots_purged=roots_purged,
        blobs_deleted=blobs_deleted,
        tree_ops_deleted=tree_ops_deleted,
        feed_events_deleted=feed_events_deleted,
        account_feed_events_deleted=account_feed_events_deleted,
        uploads_expired=uploads_expired,
        staging_orphans_deleted=staging_orphans_deleted,
        owners_recomputed=owners_recomputed,
        invitations_expired=invitations_expired,
    )
