"""Shared privacy-aware projection for public root views."""

from __future__ import annotations

import sqlite3
from collections import deque
from typing import cast

from .models import Root, RootKind, RootParent
from .policy import VaultRole, vault_role


def _visible_covering_lead(
    conn: sqlite3.Connection,
    user_id: str,
    root_id: str,
    first_lead_id: str | None,
) -> str | None:
    # Walk incoming coverage breadth first. Every projected edge decreases
    # the distance to a visible non-companion grant, so even independently
    # projected rows cannot form a cycle. Placement preferences break ties.
    pending: deque[tuple[str, str | None]] = deque([(root_id, None)])
    seen = {root_id}
    while pending:
        member, first_hop = pending.popleft()
        suppliers = conn.execute(
            """SELECT lead.vault_id, lead.grant_origin
               FROM vault_shares AS member
               JOIN companion_coverage AS c ON c.companion_share_id = member.id
               JOIN vault_shares AS lead ON lead.id = c.lead_share_id
               LEFT JOIN vault_shares AS invitation ON invitation.id = member.group_id
               WHERE member.vault_id = ? AND member.user_id = ?
                 AND member.status = 'active' AND member.grant_origin = 'companion'
                 AND lead.user_id = member.user_id AND lead.status = 'active'
               ORDER BY (lead.vault_id = invitation.vault_id) DESC,
                        (lead.vault_id = ?) DESC, lead.created_at, lead.vault_id""",
            (member, user_id, first_lead_id),
        )
        for supplier in suppliers:
            lead = supplier["vault_id"]
            if lead in seen:
                continue
            seen.add(lead)
            if vault_role(conn, user_id, lead) is None:
                continue
            if supplier["grant_origin"] != "companion":
                return first_hop or lead
            pending.append((lead, first_hop or lead))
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
    elif (
        first_lead_id is not None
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
