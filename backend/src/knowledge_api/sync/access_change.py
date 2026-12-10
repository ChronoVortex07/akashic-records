"""Transactional access diffs for roots and every root nested below them."""

from __future__ import annotations

import sqlite3
from collections.abc import Iterable
from typing import TypeAlias

from . import policy
from .account_feed import AccountFeedCoordinator, AccountFeedKind, AccountFeedNotification
from .policy import VaultRole

AccessSnapshot: TypeAlias = dict[tuple[str, str], VaultRole]


def capture_access(conn: sqlite3.Connection, root_ids: Iterable[str]) -> AccessSnapshot:
    roots = set(root_ids)
    for root_id in tuple(roots):
        roots.update(policy.descendant_roots(conn, root_id, include_trashed=True))
    snapshot: AccessSnapshot = {}
    for root_id in sorted(roots):
        chain = policy.root_chain(conn, root_id)
        if not chain:
            continue
        placeholders = ", ".join("?" for _ in chain)
        candidates = {row["owner_id"] for row in chain}
        candidates.update(row["user_id"] for row in conn.execute(
            f"""SELECT DISTINCT user_id FROM vault_shares
                WHERE vault_id IN ({placeholders}) AND status = 'active'
                  AND user_id IS NOT NULL""",
            [row["id"] for row in chain],
        ))
        for user_id in sorted(candidates):
            role = policy.vault_role(conn, user_id, root_id)
            if role is not None:
                snapshot[user_id, root_id] = role
    return snapshot


def apply_access_change(
    conn: sqlite3.Connection,
    before: AccessSnapshot,
    after: AccessSnapshot,
    now: str,
    account_events: AccountFeedCoordinator,
) -> list[AccountFeedNotification]:
    """Write kicks and account events; the caller publishes only after commit."""

    notifications: list[AccountFeedNotification] = []
    for user_id, root_id in sorted(before.keys() | after.keys()):
        old_role = before.get((user_id, root_id))
        new_role = after.get((user_id, root_id))
        if old_role == new_role:
            continue
        if old_role is not None:
            conn.execute(
                """INSERT INTO kick_outbox(kind, target_id, created_at, next_attempt_at)
                   VALUES ('user_root', ?, ?, ?)""",
                (f"{user_id}:{root_id}", now, now),
            )
        kind: AccountFeedKind = "root.added" if old_role is None else "root.removed" if new_role is None else "root.updated"
        notification = account_events.append(conn, user_id, kind, root_id)
        if notification is not None:
            notifications.append(notification)
    return notifications
