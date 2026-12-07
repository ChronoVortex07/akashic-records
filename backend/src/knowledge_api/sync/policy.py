"""The single authorization policy for synchronized vaults and nodes."""

from __future__ import annotations

import sqlite3
from enum import StrEnum


class NotVisible(Exception):
    """The requested object is absent or is deliberately concealed from the user."""


class VaultRole(StrEnum):
    OWNER = "owner"
    MANAGER = "manager"
    EDITOR = "editor"
    VIEWER = "viewer"


class Permission(StrEnum):
    READ = "read"
    WRITE = "write"
    RESTORE = "restore"
    EMPTY_TRASH = "empty_trash"
    SHARE = "share"


_PERMISSIONS = {
    VaultRole.VIEWER: frozenset({Permission.READ}),
    VaultRole.EDITOR: frozenset({Permission.READ, Permission.WRITE}),
    VaultRole.MANAGER: frozenset(
        {Permission.READ, Permission.WRITE, Permission.RESTORE, Permission.SHARE}
    ),
    VaultRole.OWNER: frozenset(Permission),
}


def vault_role(
    conn: sqlite3.Connection,
    user_id: str,
    vault_id: str,
) -> VaultRole | None:
    row = conn.execute(
        """SELECT v.owner_id, v.deleted_at, u.status AS owner_status
           FROM vaults AS v JOIN users AS u ON u.id = v.owner_id
           WHERE v.id = ?""",
        (vault_id,),
    ).fetchone()
    # A vault whose owner is suspended or deleted grants nothing to anyone.
    if (
        row is None
        or row["deleted_at"] is not None
        or row["owner_status"] != "active"
    ):
        return None
    if row["owner_id"] == user_id:
        return VaultRole.OWNER
    share = conn.execute(
        """SELECT s.role
           FROM vault_shares AS s
           JOIN users AS u ON u.id = s.user_id
           WHERE s.vault_id = ? AND s.user_id = ?
             AND s.status = 'active' AND u.status = 'active'""",
        (vault_id, user_id),
    ).fetchone()
    return None if share is None else VaultRole(share["role"])


def require(
    conn: sqlite3.Connection,
    user_id: str,
    vault_id: str,
    need: Permission,
) -> None:
    role = vault_role(conn, user_id, vault_id)
    if role is None or need not in _PERMISSIONS[role]:
        raise NotVisible()


def require_node(
    conn: sqlite3.Connection,
    user_id: str,
    node_id: str,
    need: Permission,
    *,
    allow_trashed: bool = False,
) -> sqlite3.Row:
    row = conn.execute("SELECT * FROM nodes WHERE id = ?", (node_id,)).fetchone()
    if row is None:
        raise NotVisible()
    require(conn, user_id, row["vault_id"], need)
    if not allow_trashed and row["deleted_at"] is not None and need not in {
        Permission.RESTORE,
        Permission.EMPTY_TRASH,
    }:
        raise NotVisible()
    return row


def can_read_blob(conn: sqlite3.Connection, user_id: str, sha256: str) -> bool:
    """Content-address reuse requires a readable reference, not a quota owner."""

    references = conn.execute(
        """SELECT node_id FROM versions WHERE sha256 = ?
           UNION SELECT node_id FROM thumbnails WHERE sha256 = ?""",
        (sha256, sha256),
    )
    for reference in references:
        try:
            require_node(conn, user_id, reference["node_id"], Permission.READ)
        except NotVisible:
            continue
        return True
    return False


def require_write_session(
    conn: sqlite3.Connection, user_id: str, session_id: str, node_id: str, now: str,
) -> None:
    """Revalidate a restore actor inside the transaction that commits its state."""

    session = conn.execute(
        """SELECT 1 FROM device_sessions AS s JOIN users AS u ON u.id = s.user_id
           WHERE s.id = ? AND s.user_id = ? AND s.revoked_at IS NULL
             AND julianday(s.expires_at) > julianday(?) AND u.status = 'active'""",
        (session_id, user_id, now),
    ).fetchone()
    if session is None:
        raise NotVisible()
    require_node(conn, user_id, node_id, Permission.WRITE)
