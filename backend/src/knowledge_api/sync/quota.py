"""Per-owner storage quota accounting for synchronized vaults."""

from __future__ import annotations

import sqlite3


class QuotaExceeded(Exception):
    """The vault owner has insufficient storage for new attachment bytes."""

    def __init__(
        self,
        used_bytes: int,
        quota_bytes: int,
        owner_user_id: str,
        owner_display_name: str,
    ) -> None:
        super().__init__("storage quota exceeded")
        self.used_bytes = used_bytes
        self.quota_bytes = quota_bytes
        self.owner_user_id = owner_user_id
        self.owner_display_name = owner_display_name


def vault_owner(conn: sqlite3.Connection, vault_id: str) -> str:
    """Return the user whose quota applies to a vault."""

    row = conn.execute(
        "SELECT owner_id FROM vaults WHERE id = ?",
        (vault_id,),
    ).fetchone()
    if row is None:
        raise LookupError("vault not found")
    return str(row["owner_id"])


def holds_blob(conn: sqlite3.Connection, owner_id: str, sha256: str) -> bool:
    """Return whether the owner's vaults reference a blob as content or a thumbnail."""

    row = conn.execute(
        """SELECT 1
           FROM (
               SELECT version.sha256
               FROM versions AS version
               JOIN nodes AS node ON node.id = version.node_id
               JOIN vaults AS vault ON vault.id = node.vault_id
               WHERE vault.owner_id = ?
               UNION ALL
               SELECT thumbnail.sha256
               FROM thumbnails AS thumbnail
               JOIN versions AS version ON version.id = thumbnail.version_id
               JOIN nodes AS node ON node.id = version.node_id
               JOIN vaults AS vault ON vault.id = node.vault_id
               WHERE vault.owner_id = ?
           ) AS reference
           WHERE reference.sha256 = ?
           LIMIT 1""",
        (owner_id, owner_id, sha256),
    ).fetchone()
    return row is not None


def recompute(conn: sqlite3.Connection, owner_id: str) -> int:
    """Recompute, store, and return an owner's current storage usage."""

    blob_row = conn.execute(
        """SELECT COALESCE(SUM(blob.size), 0) AS bytes
           FROM blobs AS blob
           WHERE blob.sha256 IN (
               SELECT version.sha256
               FROM versions AS version
               JOIN nodes AS node ON node.id = version.node_id
               JOIN vaults AS vault ON vault.id = node.vault_id
               WHERE vault.owner_id = ?
               UNION
               SELECT thumbnail.sha256
               FROM thumbnails AS thumbnail
               JOIN versions AS version ON version.id = thumbnail.version_id
               JOIN nodes AS node ON node.id = version.node_id
               JOIN vaults AS vault ON vault.id = node.vault_id
               WHERE vault.owner_id = ?
           )""",
        (owner_id, owner_id),
    ).fetchone()
    document_row = conn.execute(
        """SELECT COALESCE(SUM(LENGTH(document.state)), 0) AS bytes
           FROM documents AS document
           JOIN nodes AS node ON node.id = document.node_id
           JOIN vaults AS vault ON vault.id = node.vault_id
           WHERE vault.owner_id = ? AND node.kind = 'note'""",
        (owner_id,),
    ).fetchone()
    upload_row = conn.execute(
        """SELECT COALESCE(SUM(upload.size), 0) AS bytes
           FROM uploads AS upload
           JOIN vaults AS vault ON vault.id = upload.vault_id
           WHERE vault.owner_id = ?
             AND upload.status IN ('open', 'committing')""",
        (owner_id,),
    ).fetchone()

    used_bytes = int(blob_row["bytes"] + document_row["bytes"] + upload_row["bytes"])
    conn.execute(
        "UPDATE users SET used_bytes = ? WHERE id = ?",
        (used_bytes, owner_id),
    )
    return used_bytes


def require_room(conn: sqlite3.Connection, owner_id: str, new_bytes: int) -> None:
    """Raise when adding bytes would exceed the owner's stored quota."""

    if new_bytes == 0:
        return

    row = conn.execute(
        """SELECT used_bytes, quota_bytes, display_name
           FROM users
           WHERE id = ?""",
        (owner_id,),
    ).fetchone()
    if row is None:
        raise LookupError("quota owner not found")
    if row["used_bytes"] + new_bytes > row["quota_bytes"]:
        raise QuotaExceeded(
            used_bytes=row["used_bytes"],
            quota_bytes=row["quota_bytes"],
            owner_user_id=owner_id,
            owner_display_name=row["display_name"],
        )
