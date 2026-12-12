"""Shared privacy-aware projection for public root views."""

from __future__ import annotations

import sqlite3
from typing import cast

from .models import Root, RootKind, RootParent
from .policy import VaultRole, vault_role


def _visible_covering_lead(
    conn: sqlite3.Connection,
    user_id: str,
    root_id: str,
    first_lead_id: str | None,
) -> str | None:
    # Coverage supplies the candidates. The invitation only orders them for
    # placement, even when acceptance merged its lead into a different share.
    suppliers = conn.execute(
        """SELECT lead.vault_id
           FROM vault_shares AS member
           JOIN companion_coverage AS c ON c.companion_root_id = member.vault_id
           JOIN vault_shares AS lead ON lead.id = c.lead_share_id
           LEFT JOIN vault_shares AS invitation ON invitation.id = member.group_id
           WHERE member.vault_id = ? AND member.user_id = ?
             AND member.status = 'active' AND member.grant_origin = 'companion'
             AND lead.user_id = member.user_id AND lead.status = 'active'
           ORDER BY (lead.vault_id = invitation.vault_id) DESC,
                    (lead.vault_id = ?) DESC, lead.created_at, lead.vault_id""",
        (root_id, user_id, first_lead_id),
    )
    for supplier in suppliers:
        if vault_role(conn, user_id, supplier["vault_id"]) is not None:
            return supplier["vault_id"]
    return None


def project_root(
    conn: sqlite3.Connection,
    row: sqlite3.Row | dict[str, object],
    role: VaultRole,
    user_id: str,
) -> Root:
    parent = None
    parent_root_id = cast(str | None, row["parent_root_id"])
    mount_node_id = cast(str | None, row["mount_node_id"])
    if (
        parent_root_id is not None
        and mount_node_id is not None
        and vault_role(conn, user_id, parent_root_id) is not None
    ):
        parent = RootParent(parent_root_id, mount_node_id)

    root_id = cast(str, row["id"])
    kind = cast(RootKind, row["kind"])
    first_lead_id = cast(str | None, row["lead_root_id"])
    lead_root_id = None
    if kind == "file" and role is not VaultRole.OWNER:
        lead_root_id = _visible_covering_lead(conn, user_id, root_id, first_lead_id)
    if (
        lead_root_id is None
        and first_lead_id is not None
        and vault_role(conn, user_id, first_lead_id) is not None
    ):
        lead_root_id = first_lead_id

    return Root(
        id=root_id,
        name=cast(str, row["name"]),
        kind=kind,
        role=role,
        owner_name=cast(str, row["owner_name"]),
        parent=parent,
        lead_root_id=lead_root_id,
    )
