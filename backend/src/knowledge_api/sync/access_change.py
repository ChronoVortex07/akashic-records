"""Transactional access diffs for roots and every root nested below them."""

from __future__ import annotations

import json
import sqlite3
from collections.abc import Iterable

from . import policy
from .account_feed import AccountFeedCoordinator, AccountFeedKind, AccountFeedNotification
from .policy import VaultRole
from .root_projection import visible_covering_lead


class AccessSnapshot(dict[tuple[str, str], VaultRole]):
    def __init__(self) -> None:
        super().__init__()
        self.leads: dict[tuple[str, str], str | None] = {}


def capture_access(conn: sqlite3.Connection, root_ids: Iterable[str]) -> AccessSnapshot:
    roots = set(root_ids)
    for root_id in tuple(roots):
        roots.update(policy.descendant_roots(conn, root_id, include_trashed=True))
    snapshot = AccessSnapshot()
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
    # A change of supplier can reparent a whole chain outside the tree being
    # modified. Keep these projections separate from the role and kick scope.
    # Include the starting ids on both sides of acceptance and removal.
    for row in conn.execute(
        """WITH RECURSIVE affected(id) AS (
               SELECT id FROM vault_shares WHERE vault_id IN (SELECT value FROM json_each(?))
               UNION
               SELECT member.id FROM affected
               JOIN companion_coverage AS c ON c.lead_share_id = affected.id
               JOIN vault_shares AS member ON member.id = c.companion_share_id
               WHERE member.status = 'active' AND member.grant_origin = 'companion'
           )
           SELECT s.user_id, s.vault_id, c.lead_root_id FROM affected
           JOIN vault_shares AS s ON s.id = affected.id
           LEFT JOIN companions AS c ON c.root_id = s.vault_id
           WHERE s.status = 'active' AND s.grant_origin = 'companion'""",
        (json.dumps(sorted(roots)),),
    ):
        user_id, root_id = row["user_id"], row["vault_id"]
        if policy.vault_role(conn, user_id, root_id) is not None:
            snapshot.leads[user_id, root_id] = visible_covering_lead(
                conn, user_id, root_id, row["lead_root_id"],
            )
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
    keys = before.keys() | after.keys() | before.leads.keys() | after.leads.keys()
    notified: set[tuple[str, str]] = set()
    for user_id, root_id in sorted(keys):
        old_role = before.get((user_id, root_id))
        new_role = after.get((user_id, root_id))
        if old_role == new_role:
            if before.leads.get((user_id, root_id)) == after.leads.get((user_id, root_id)):
                continue
            kind: AccountFeedKind = "root.updated"
        elif old_role is None:
            kind = "root.added"
        else:
            conn.execute(
                """INSERT INTO kick_outbox(kind, target_id, created_at, next_attempt_at)
                   VALUES ('user_root', ?, ?, ?)""",
                (f"{user_id}:{root_id}", now, now),
            )
            kind = "root.removed" if new_role is None else "root.updated"
        notified.add((user_id, root_id))
        notification = account_events.append(conn, user_id, kind, root_id)
        if notification is not None:
            notifications.append(notification)
    # Everyone else who still sees a root whose people changed refreshes their
    # people view of it. The changed person already received their own event.
    changed = sorted({root_id for user_id, root_id in keys if before.get((user_id, root_id)) != after.get((user_id, root_id))})
    for root_id in changed:
        for user_id, member_root in sorted(after):
            if member_root != root_id or (user_id, root_id) in notified:
                continue
            notified.add((user_id, root_id))
            notification = account_events.append(conn, user_id, "root.updated", root_id)
            if notification is not None:
                notifications.append(notification)
    return notifications
