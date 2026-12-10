"""Transactional whole-vault invitations and membership changes."""

from __future__ import annotations

import secrets
import sqlite3
from datetime import datetime, timedelta
from typing import Literal

from knowledge_api.accounts.email import normalize_email
from knowledge_api.audit import AuditLog
from knowledge_api.clock import Clock, format_utc
from knowledge_api.db import Database
from knowledge_api.errors import ApiError, ErrorCode

from . import policy
from .access_change import apply_access_change, capture_access
from .account_feed import AccountFeedCoordinator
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
                    AND v.deleted_at IS NULL
                    AND s.status = 'waiting' AND s.expires_at > ?"""


def _inherited_role(conn: sqlite3.Connection, vault_id: str, user_id: str) -> VaultRole | None:
    row = conn.execute("SELECT parent_root_id FROM vaults WHERE id = ?", (vault_id,)).fetchone()
    if row is None or row["parent_root_id"] is None:
        return None
    return policy.vault_role(conn, user_id, row["parent_root_id"])


def _role_inherited() -> ApiError:
    return ApiError(409, ErrorCode.ROLE_INHERITED, "Access from a folder above")


def people_rows(conn: sqlite3.Connection, vault_id: str) -> list[dict]:
    """The authoritative roster shared by the people API and relay labels."""

    chain = policy.root_chain(conn, vault_id)
    if not chain:
        return []
    placeholders = ", ".join("?" for _ in chain)
    rows = conn.execute(
        f"""SELECT u.id AS user_id, u.display_name, u.email
            FROM users AS u
            WHERE u.status = 'active' AND (u.id = ? OR u.id IN (
                SELECT user_id FROM vault_shares
                WHERE vault_id IN ({placeholders}) AND status = 'active'
            ))
            ORDER BY u.display_name COLLATE NOCASE, u.id""",
        (chain[0]["owner_id"], *[row["id"] for row in chain]),
    ).fetchall()
    result = []
    for row in rows:
        role = policy.vault_role(conn, row["user_id"], vault_id)
        if role is None:
            continue
        inherited = role is not VaultRole.OWNER and _inherited_role(conn, vault_id, row["user_id"]) == role
        result.append({**dict(row), "role": role, "inherited": inherited})
    return result


class ShareService:
    def __init__(
        self,
        db: Database,
        audit: AuditLog,
        clock: Clock,
        account_events: AccountFeedCoordinator | None = None,
    ) -> None:
        self._db = db
        self._audit = audit
        self._clock = clock
        self._account_events = account_events or AccountFeedCoordinator()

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
    def _member(conn: sqlite3.Connection, vault_id: str, user_id: str) -> sqlite3.Row | None:
        owner = conn.execute("SELECT owner_id FROM vaults WHERE id = ?", (vault_id,)).fetchone()
        if owner is None or owner["owner_id"] == user_id:
            raise NotVisible()
        return conn.execute(
            """SELECT s.*, u.display_name, u.email AS primary_email FROM vault_shares AS s
               JOIN users AS u ON u.id = s.user_id
               WHERE s.vault_id = ? AND s.user_id = ? AND s.status = 'active'""",
            (vault_id, user_id),
        ).fetchone()

    def set_role(self, actor_id: str, session_id: str, vault_id: str, user_id: str, role: str) -> Person:
        granted_role = self._role(role)
        now = format_utc(self._clock.now())
        notifications: list[tuple[str, int]] = []
        with self._db.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            policy.require(conn, actor_id, vault_id, Permission.SHARE)
            row = self._member(conn, vault_id, user_id)
            inherited = _inherited_role(conn, vault_id, user_id)
            if inherited is not None and policy._ROLE_RANK[granted_role] <= policy._ROLE_RANK[inherited]:
                raise _role_inherited()
            if row is None and inherited is None:
                raise NotVisible()
            before = capture_access(conn, [vault_id])
            role_was_inherited = (
                inherited is not None
                and before.get((user_id, vault_id)) == inherited
            )
            if row is None:
                # Inherited people already have access: a raise is active immediately.
                share_id = secrets.token_hex(16)
                conn.execute(
                    """INSERT INTO vault_shares
                       (id, vault_id, user_id, email, role, status, invited_by,
                        created_at, updated_at, expires_at)
                       SELECT ?, ?, id, email, ?, 'active', ?, ?, ?, ?
                       FROM users WHERE id = ? AND status = 'active'""",
                    (share_id, vault_id, granted_role, actor_id, now, now,
                     format_utc(self._clock.now() + INVITATION_TTL), user_id),
                )
                self._audit.record(
                    conn, action="share.raised", actor_user_id=actor_id,
                    device_session_id=session_id, target_type="share", target_id=share_id,
                    details={"vault_id": vault_id, "user_id": user_id, "old_role": str(inherited), "role": str(granted_role)},
                )
            elif row["role"] != granted_role:
                conn.execute("UPDATE vault_shares SET role = ?, updated_at = ? WHERE id = ?", (granted_role, now, row["id"]))
                self._audit.record(
                    conn, action="share.raised" if role_was_inherited else "share.role_changed", actor_user_id=actor_id,
                    device_session_id=session_id, target_type="share", target_id=row["id"],
                    details={"vault_id": vault_id, "user_id": user_id, "old_role": row["role"], "role": str(granted_role)},
                )
            notifications = apply_access_change(
                conn, before, capture_access(conn, [vault_id]), now, self._account_events,
            )
            user = conn.execute("SELECT display_name, email FROM users WHERE id = ?", (user_id,)).fetchone()
            result = Person(user_id, user["display_name"], granted_role, user["email"])
        self._account_events.publish_many(notifications)
        return result

    def _end_membership(self, actor_id: str, session_id: str, vault_id: str,
                        user_id: str, status: Literal["removed", "left"]) -> None:
        now = format_utc(self._clock.now())
        notifications: list[tuple[str, int]] = []
        with self._db.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            policy.require(conn, actor_id, vault_id, Permission.READ if status == "left" else Permission.SHARE)
            row = self._member(conn, vault_id, user_id)
            if row is None:
                if _inherited_role(conn, vault_id, user_id) is not None:
                    raise _role_inherited()
                raise NotVisible()
            before = capture_access(conn, [vault_id])
            conn.execute("UPDATE vault_shares SET status = ?, updated_at = ? WHERE id = ?", (status, now, row["id"]))
            self._audit_change(conn, status, actor_id, session_id, row)
            notifications = apply_access_change(
                conn, before, capture_access(conn, [vault_id]), now, self._account_events,
            )
        self._account_events.publish_many(notifications)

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
            people = [Person(r["user_id"], r["display_name"], VaultRole(r["role"]), r["email"] if privileged else None, r["inherited"]) for r in rows]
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
        notifications: list[tuple[str, int]] = []
        with self._db.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute(_INVITATIONS + " AND s.id = ?", (user_id, now, invitation_id)).fetchone()
            if row is None:
                raise NotVisible()
            before = capture_access(conn, [row["vault_id"]])
            conn.execute("UPDATE vault_shares SET user_id = ?, status = ?, updated_at = ? WHERE id = ?", (user_id, status, now, invitation_id))
            self._audit_change(conn, "accepted" if status == "active" else "declined", user_id, session_id, row)
            if status == "active":
                policy.require(conn, user_id, row["vault_id"], Permission.READ)
                role = policy.vault_role(conn, user_id, row["vault_id"])
                assert role is not None  # required above, in the same transaction
                result = Vault(row["vault_id"], row["vault_name"], role, row["owner_name"])
            else:
                result = None
            notifications = apply_access_change(
                conn, before, capture_access(conn, [row["vault_id"]]), now, self._account_events,
            )
        self._account_events.publish_many(notifications)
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
