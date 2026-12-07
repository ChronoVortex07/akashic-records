"""Transactional whole-vault invitations and membership changes."""

from __future__ import annotations

import secrets
import sqlite3
from datetime import datetime, timedelta
from typing import Any, Literal

from knowledge_api.accounts.email import normalize_email
from knowledge_api.audit import AuditLog
from knowledge_api.clock import Clock, format_utc
from knowledge_api.db import Database

from . import policy
from .models import Invitation, PendingInvitation, PeopleView, Person, Vault
from .policy import NotVisible, Permission, VaultRole

INVITATION_TTL = timedelta(days=30)

# Both listing and answering use the same primary-email and active-account gate.
_INVITATIONS = """SELECT s.*, v.name AS vault_name, owner.display_name AS owner_name,
                         inviter.display_name AS from_name
                  FROM vault_shares AS s
                  JOIN users AS recipient ON recipient.email = s.email
                  JOIN vaults AS v ON v.id = s.vault_id
                  JOIN users AS owner ON owner.id = v.owner_id
                  JOIN users AS inviter ON inviter.id = s.invited_by
                  WHERE recipient.id = ? AND recipient.status = 'active'
                    AND s.status = 'waiting' AND s.expires_at > ?"""


def people_rows(conn: sqlite3.Connection, vault_id: str) -> list[sqlite3.Row]:
    """The authoritative roster shared by the people API and relay labels."""

    return conn.execute(
        """SELECT u.id AS user_id, u.display_name, u.email, 'owner' AS role
           FROM vaults AS v JOIN users AS u ON u.id = v.owner_id WHERE v.id = ?
           UNION ALL
           SELECT u.id, u.display_name, u.email, s.role
           FROM vault_shares AS s JOIN users AS u ON u.id = s.user_id
           JOIN vaults AS v ON v.id = s.vault_id
           WHERE s.vault_id = ? AND s.status = 'active' AND u.status = 'active'
             AND u.id <> v.owner_id
           ORDER BY display_name COLLATE NOCASE, user_id""", (vault_id, vault_id),
    ).fetchall()


class ShareService:
    def __init__(
        self,
        db: Database,
        audit: AuditLog,
        clock: Clock,
        account_feed: Any = None,
        notifier: Any = None,
    ) -> None:
        self._db = db
        self._audit = audit
        self._clock = clock
        self._account_feed = account_feed
        self._notifier = notifier

    @staticmethod
    def _role(role: str) -> VaultRole:
        value = VaultRole(role)
        if value is VaultRole.OWNER:
            raise ValueError("The owner role cannot be granted")
        return value

    def invite(self, actor_id: str, session_id: str, vault_id: str, email: str, role: str) -> None:
        normalized = normalize_email(email)
        if normalized is None:
            raise ValueError("Invalid email address")
        granted_role = self._role(role)
        now_value = self._clock.now()
        now = format_utc(now_value)
        with self._db.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            policy.require(conn, actor_id, vault_id, Permission.SHARE)
            # A fixed query path for every recipient, including existing members.
            # Waiting rows never bind an account or reveal its existence/status.
            # Audit and expire a stale blocker before inserting its replacement.
            # INSERT ... SELECT executes even when no row expires, and writes the
            # same ids/role-only system event as maintenance without branching.
            conn.execute(
                """INSERT INTO audit_events
                   (at, actor_user_id, device_session_id, action, target_type, target_id, details_json)
                   SELECT ?, NULL, NULL, 'share.expired', 'share', id,
                          json_object('role', role, 'vault_id', vault_id)
                   FROM vault_shares
                   WHERE vault_id = ? AND email = ? AND status = 'waiting' AND expires_at <= ?""",
                (now, vault_id, normalized, now),
            )
            conn.execute(
                """UPDATE vault_shares SET status = 'expired', updated_at = ?
                   WHERE vault_id = ? AND email = ? AND status = 'waiting' AND expires_at <= ?""",
                (now, vault_id, normalized, now),
            )
            conn.execute(
                """INSERT INTO vault_shares
                   (id, vault_id, email, role, status, invited_by, created_at, updated_at, expires_at)
                   SELECT ?, ?, ?, ?, 'waiting', ?, ?, ?, ?
                   WHERE NOT EXISTS (
                       SELECT 1 FROM vault_shares
                       WHERE vault_id = ? AND email = ? AND status = 'waiting'
                   ) AND NOT EXISTS (
                       SELECT 1 FROM users AS u JOIN vaults AS v ON v.owner_id = u.id
                       WHERE v.id = ? AND u.email = ?
                   ) AND NOT EXISTS (
                       SELECT 1 FROM vault_shares AS s JOIN users AS u ON u.id = s.user_id
                       WHERE s.vault_id = ? AND u.email = ? AND s.status = 'active'
                   )""",
                (secrets.token_hex(16), vault_id, normalized, granted_role, actor_id,
                 now, now, format_utc(now_value + INVITATION_TTL),
                 vault_id, normalized, vault_id, normalized, vault_id, normalized),
            )
            # Audit the authorized invitation request uniformly, including no-ops.
            # The event exposes only the vault and requested role, never the email.
            self._audit.record(
                conn, action="share.invited", actor_user_id=actor_id,
                device_session_id=session_id, target_type="vault", target_id=vault_id,
                details={"role": str(granted_role)},
            )

    def _audit_change(self, conn: sqlite3.Connection, action: str, actor_id: str | None,
                      session_id: str | None, share: sqlite3.Row) -> None:
        self._audit.record(
            conn, action=f"share.{action}", actor_user_id=actor_id,
            device_session_id=session_id, target_type="share", target_id=share["id"],
            details={"vault_id": share["vault_id"], "role": share["role"]},
        )

    def withdraw(self, actor_id: str, session_id: str, vault_id: str, invitation_id: str) -> None:
        now = format_utc(self._clock.now())
        with self._db.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            policy.require(conn, actor_id, vault_id, Permission.SHARE)
            row = conn.execute(
                """SELECT * FROM vault_shares WHERE id = ? AND vault_id = ?
                   AND status = 'waiting' AND expires_at > ?""",
                (invitation_id, vault_id, now),
            ).fetchone()
            if row is None:
                raise NotVisible()
            conn.execute("UPDATE vault_shares SET status = 'withdrawn', updated_at = ? WHERE id = ?", (now, invitation_id))
            self._audit_change(conn, "withdrawn", actor_id, session_id, row)

    @staticmethod
    def _member(conn: sqlite3.Connection, vault_id: str, user_id: str) -> sqlite3.Row:
        owner = conn.execute("SELECT owner_id FROM vaults WHERE id = ?", (vault_id,)).fetchone()
        if owner is None or owner["owner_id"] == user_id:
            raise NotVisible()
        row = conn.execute(
            """SELECT s.*, u.display_name, u.email AS primary_email FROM vault_shares AS s
               JOIN users AS u ON u.id = s.user_id
               WHERE s.vault_id = ? AND s.user_id = ? AND s.status = 'active'""",
            (vault_id, user_id),
        ).fetchone()
        if row is None:
            raise NotVisible()
        return row

    @staticmethod
    def _kick(conn: sqlite3.Connection, user_id: str, vault_id: str, now: str) -> None:
        conn.execute(
            """INSERT INTO kick_outbox(kind, target_id, created_at, next_attempt_at)
               VALUES ('user_root', ?, ?, ?)""", (f"{user_id}:{vault_id}", now, now),
        )

    def set_role(self, actor_id: str, session_id: str, vault_id: str, user_id: str, role: str) -> Person:
        granted_role = self._role(role)
        now = format_utc(self._clock.now())
        notifications: list[tuple[str, int]] = []
        with self._db.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            policy.require(conn, actor_id, vault_id, Permission.SHARE)
            row = self._member(conn, vault_id, user_id)
            if row["role"] != granted_role:
                conn.execute("UPDATE vault_shares SET role = ?, updated_at = ? WHERE id = ?", (granted_role, now, row["id"]))
                self._kick(conn, user_id, vault_id, now)
                self._audit.record(
                    conn, action="share.role_changed", actor_user_id=actor_id,
                    device_session_id=session_id, target_type="share", target_id=row["id"],
                    details={"vault_id": vault_id, "user_id": user_id, "old_role": row["role"], "role": str(granted_role)},
                )
                notifications = self._account_events(
                    conn,
                    self._visible_users(conn, vault_id),
                    "root.updated",
                    vault_id,
                )
            result = Person(user_id, row["display_name"], granted_role, row["primary_email"])
        self._publish_accounts(notifications)
        return result

    def _end_membership(self, actor_id: str, session_id: str, vault_id: str,
                        user_id: str, status: Literal["removed", "left"]) -> None:
        now = format_utc(self._clock.now())
        notification: tuple[str, int] | None = None
        with self._db.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            policy.require(conn, actor_id, vault_id, Permission.READ if status == "left" else Permission.SHARE)
            row = self._member(conn, vault_id, user_id)
            conn.execute("UPDATE vault_shares SET status = ?, updated_at = ? WHERE id = ?", (status, now, row["id"]))
            self._kick(conn, user_id, vault_id, now)
            self._audit_change(conn, status, actor_id, session_id, row)
            notification = self._account_event(
                conn, user_id, "root.removed", vault_id
            )
        self._publish_account(notification)

    def remove(self, actor_id: str, session_id: str, vault_id: str, user_id: str) -> None:
        self._end_membership(actor_id, session_id, vault_id, user_id, "removed")

    def leave(self, user_id: str, session_id: str, vault_id: str) -> None:
        self._end_membership(user_id, session_id, vault_id, user_id, "left")

    def people(self, user_id: str, vault_id: str) -> PeopleView:
        with self._db.connect() as conn:
            conn.execute("BEGIN")
            policy.require(conn, user_id, vault_id, Permission.READ)
            privileged = policy.vault_role(conn, user_id, vault_id) in {VaultRole.OWNER, VaultRole.MANAGER}
            rows = people_rows(conn, vault_id)
            people = [Person(r["user_id"], r["display_name"], VaultRole(r["role"]), r["email"] if privileged else None) for r in rows]
            invitations = None
            if privileged:
                rows = conn.execute(
                    """SELECT id, email, role, status, created_at FROM vault_shares
                       WHERE vault_id = ? AND (status = 'declined' OR (status = 'waiting' AND expires_at > ?))
                       ORDER BY created_at, id""", (vault_id, format_utc(self._clock.now())),
                ).fetchall()
                invitations = [PendingInvitation(r["id"], r["email"], VaultRole(r["role"]), r["status"], r["created_at"]) for r in rows]
            return PeopleView(people, invitations)

    def my_invitations(self, user_id: str) -> list[Invitation]:
        with self._db.connect() as conn:
            rows = conn.execute(_INVITATIONS + " ORDER BY s.created_at, s.id", (user_id, format_utc(self._clock.now()))).fetchall()
            return [Invitation(r["id"], r["vault_id"], r["vault_name"], r["from_name"], VaultRole(r["role"]), r["created_at"]) for r in rows]

    def _answer(self, user_id: str, session_id: str, invitation_id: str,
                status: Literal["active", "declined"]) -> Vault | None:
        now = format_utc(self._clock.now())
        notification: tuple[str, int] | None = None
        with self._db.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute(_INVITATIONS + " AND s.id = ?", (user_id, now, invitation_id)).fetchone()
            if row is None:
                raise NotVisible()
            conn.execute("UPDATE vault_shares SET user_id = ?, status = ?, updated_at = ? WHERE id = ?", (user_id, status, now, invitation_id))
            self._audit_change(conn, "accepted" if status == "active" else "declined", user_id, session_id, row)
            if status == "active":
                policy.require(conn, user_id, row["vault_id"], Permission.READ)
                notification = self._account_event(
                    conn, user_id, "root.added", row["vault_id"]
                )
                result = Vault(row["vault_id"], row["vault_name"], VaultRole(row["role"]), row["owner_name"])
            else:
                result = None
        self._publish_account(notification)
        return result

    def accept(self, user_id: str, session_id: str, invitation_id: str) -> Vault:
        vault = self._answer(user_id, session_id, invitation_id, "active")
        assert vault is not None
        return vault

    def decline(self, user_id: str, session_id: str, invitation_id: str) -> None:
        self._answer(user_id, session_id, invitation_id, "declined")

    def expire(self, now: datetime) -> int:
        timestamp = format_utc(now)
        with self._db.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            rows = conn.execute("SELECT * FROM vault_shares WHERE status = 'waiting' AND expires_at <= ?", (timestamp,)).fetchall()
            for row in rows:
                conn.execute("UPDATE vault_shares SET status = 'expired', updated_at = ? WHERE id = ?", (timestamp, row["id"]))
                self._audit_change(conn, "expired", None, None, row)
            return len(rows)

    @staticmethod
    def _visible_users(conn: sqlite3.Connection, vault_id: str) -> list[str]:
        return [
            row["user_id"]
            for row in conn.execute(
                """SELECT user_id FROM (
                       SELECT v.owner_id AS user_id, 0 AS sort_order
                       FROM vaults AS v
                       JOIN users AS u ON u.id = v.owner_id
                       WHERE v.id = ? AND v.deleted_at IS NULL
                         AND u.status = 'active'
                       UNION ALL
                       SELECT s.user_id, 1 AS sort_order
                       FROM vault_shares AS s
                       JOIN users AS u ON u.id = s.user_id
                       JOIN vaults AS v ON v.id = s.vault_id
                       WHERE s.vault_id = ? AND s.status = 'active'
                         AND v.deleted_at IS NULL AND u.status = 'active'
                         AND s.user_id <> v.owner_id
                   )
                   WHERE user_id IS NOT NULL
                   ORDER BY sort_order, user_id""",
                (vault_id, vault_id),
            )
        ]

    def _account_event(
        self,
        conn: sqlite3.Connection,
        user_id: str,
        kind: str,
        root_id: str,
    ) -> tuple[str, int] | None:
        if self._account_feed is None:
            return None
        return user_id, self._account_feed.append(conn, user_id, kind, root_id)

    def _account_events(
        self,
        conn: sqlite3.Connection,
        user_ids: list[str],
        kind: str,
        root_id: str,
    ) -> list[tuple[str, int]]:
        return [
            notification
            for user_id in user_ids
            if (notification := self._account_event(conn, user_id, kind, root_id))
            is not None
        ]

    def _publish_account(self, notification: tuple[str, int] | None) -> None:
        if notification is not None and self._notifier is not None:
            self._notifier.publish_account(*notification)

    def _publish_accounts(self, notifications: list[tuple[str, int]]) -> None:
        for notification in notifications:
            self._publish_account(notification)
