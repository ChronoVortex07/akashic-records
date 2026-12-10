"""Shared privacy-aware projection for public root views."""

from __future__ import annotations

import sqlite3
from typing import cast

from .models import Root, RootKind, RootParent
from .policy import VaultRole, vault_role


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

    lead_root_id = cast(str | None, row["lead_root_id"])
    if lead_root_id is not None and vault_role(conn, user_id, lead_root_id) is None:
        lead_root_id = None

    return Root(
        id=cast(str, row["id"]),
        name=cast(str, row["name"]),
        kind=cast(RootKind, row["kind"]),
        role=role,
        owner_name=cast(str, row["owner_name"]),
        parent=parent,
        lead_root_id=lead_root_id,
    )
