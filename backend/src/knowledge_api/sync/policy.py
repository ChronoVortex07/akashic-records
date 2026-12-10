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

_ROLE_RANK = {
    VaultRole.VIEWER: 0,
    VaultRole.EDITOR: 1,
    VaultRole.MANAGER: 2,
    VaultRole.OWNER: 3,
}


def root_chain(conn: sqlite3.Connection, root_id: str) -> list[sqlite3.Row]:
    """Return a root and its ancestors, self first, rejecting depth beyond eight."""

    rows = conn.execute(
        """WITH RECURSIVE chain(
               id, parent_root_id, owner_id, deleted_at, owner_status, depth
           ) AS (
               SELECT v.id, v.parent_root_id, v.owner_id, v.deleted_at,
                      u.status, 1
               FROM vaults AS v
               JOIN users AS u ON u.id = v.owner_id
               WHERE v.id = ?
               UNION ALL
               SELECT parent.id, parent.parent_root_id, parent.owner_id,
                      parent.deleted_at, owner.status, chain.depth + 1
               FROM chain
               JOIN vaults AS parent ON parent.id = chain.parent_root_id
               JOIN users AS owner ON owner.id = parent.owner_id
               WHERE chain.depth <= 8
           )
           SELECT id, parent_root_id, owner_id, deleted_at, owner_status, depth
           FROM chain
           ORDER BY depth""",
        (root_id,),
    ).fetchall()
    if len(rows) > 8:
        raise RuntimeError("root nesting exceeds 8")
    return rows


def descendant_roots(
    conn: sqlite3.Connection,
    root_id: str,
    *,
    include_trashed: bool = False,
) -> list[str]:
    """Return descendants breadth-first, ordered by id within each level."""

    if conn.execute("SELECT 1 FROM vaults WHERE id = ?", (root_id,)).fetchone() is None:
        return []
    result: list[str] = []
    frontier = [root_id]
    seen = {root_id}
    while frontier:
        placeholders = ", ".join("?" for _ in frontier)
        trashed = "" if include_trashed else "AND deleted_at IS NULL"
        rows = conn.execute(
            f"""SELECT id FROM vaults
                WHERE parent_root_id IN ({placeholders}) {trashed}
                ORDER BY id""",
            frontier,
        ).fetchall()
        next_frontier = [row["id"] for row in rows if row["id"] not in seen]
        result.extend(next_frontier)
        seen.update(next_frontier)
        frontier = next_frontier
    return result


def nesting_depth(conn: sqlite3.Connection, root_id: str) -> int:
    return len(root_chain(conn, root_id))


def vault_role(
    conn: sqlite3.Connection,
    user_id: str,
    vault_id: str,
) -> VaultRole | None:
    chain = root_chain(conn, vault_id)
    if not chain:
        return None
    if len({row["owner_id"] for row in chain}) != 1:
        raise RuntimeError("nested roots must share one owner")
    # A trashed ancestor or inactive owner makes the complete chain invisible.
    if any(
        row["deleted_at"] is not None or row["owner_status"] != "active"
        for row in chain
    ):
        return None
    if chain[0]["owner_id"] == user_id:
        return VaultRole.OWNER
    placeholders = ", ".join("?" for _ in chain)
    shares = conn.execute(
        f"""SELECT s.role
           FROM vault_shares AS s
           JOIN users AS u ON u.id = s.user_id
           WHERE s.vault_id IN ({placeholders}) AND s.user_id = ?
             AND s.status = 'active' AND u.status = 'active'""",
        (*[row["id"] for row in chain], user_id),
    ).fetchall()
    roles = [VaultRole(row["role"]) for row in shares]
    return None if not roles else max(roles, key=_ROLE_RANK.__getitem__)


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
