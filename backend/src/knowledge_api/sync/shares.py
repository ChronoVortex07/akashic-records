"""Transactional whole-vault invitations and membership changes."""

from __future__ import annotations

import secrets
import sqlite3
from collections.abc import Sequence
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
from .models import (
    CompanionView,
    Invitation,
    PendingInvitation,
    PeopleView,
    Person,
    Vault,
)
from .policy import NotVisible, Permission, VaultRole

INVITATION_TTL = timedelta(days=30)

# Both listing and answering use the same primary-email and active-account gate.
_INVITATIONS = """SELECT s.*, v.name AS vault_name, v.kind AS vault_kind,
                         owner.display_name AS owner_name,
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

    @staticmethod
    def _validated_companions(
        conn: sqlite3.Connection,
        actor_id: str,
        lead_root_id: str,
        root_ids: Sequence[str],
    ) -> list[sqlite3.Row]:
        policy.require(conn, actor_id, lead_root_id, Permission.SHARE)
        lead = conn.execute(
            "SELECT owner_id FROM vaults WHERE id = ?",
            (lead_root_id,),
        ).fetchone()
        if lead is None:  # policy.require already conceals this case
            raise NotVisible()
        companions = []
        for root_id in dict.fromkeys(root_ids):
            if root_id == lead_root_id:
                raise NotVisible()
            policy.require(conn, actor_id, root_id, Permission.SHARE)
            root = conn.execute(
                "SELECT id, owner_id, kind FROM vaults WHERE id = ?",
                (root_id,),
            ).fetchone()
            if (
                root is None
                or root["kind"] != "file"
                or root["owner_id"] != lead["owner_id"]
            ):
                raise NotVisible()
            companions.append(root)
        return companions

    @staticmethod
    def _link_companions(
        conn: sqlite3.Connection,
        lead_root_id: str,
        companions: Sequence[sqlite3.Row],
        now: str,
    ) -> None:
        for root in companions:
            conn.execute(
                """INSERT INTO companions(root_id, lead_root_id, created_at)
                   VALUES (?, ?, ?)
                   ON CONFLICT(root_id) DO UPDATE SET
                       lead_root_id = excluded.lead_root_id,
                       created_at = excluded.created_at""",
                (root["id"], lead_root_id, now),
            )

    def invite(
        self,
        actor_id: str,
        session_id: str,
        vault_id: str,
        email: str,
        role: str,
        with_roots: Sequence[str] = (),
    ) -> None:
        normalized = normalize_email(email)
        if normalized is None:
            raise ValueError("Invalid email address")
        granted_role = self._role(role)
        now_value = self._clock.now()
        now = format_utc(now_value)
        expires_at = format_utc(now_value + INVITATION_TTL)
        group_id = secrets.token_hex(16)
        with self._db.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            companions = self._validated_companions(
                conn,
                actor_id,
                vault_id,
                with_roots,
            )
            self._link_companions(conn, vault_id, companions, now)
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
                   (id, vault_id, email, role, status, invited_by, created_at,
                    updated_at, expires_at, group_id)
                   SELECT ?, ?, ?, ?, 'waiting', ?, ?, ?, ?, ?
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
                (group_id, vault_id, normalized, granted_role, actor_id,
                 now, now, expires_at, group_id,
                 vault_id, normalized, vault_id, normalized, vault_id, normalized),
            )
            for root in companions:
                root_id = root["id"]
                conn.execute(
                    """INSERT INTO audit_events
                       (at, actor_user_id, device_session_id, action,
                        target_type, target_id, details_json)
                       SELECT ?, NULL, NULL, 'share.expired', 'share', id,
                              json_object('role', role, 'vault_id', vault_id)
                       FROM vault_shares
                       WHERE vault_id = ? AND email = ? AND status = 'waiting'
                         AND expires_at <= ?
                         AND EXISTS (
                             SELECT 1 FROM vault_shares
                             WHERE id = ? AND group_id = ? AND status = 'waiting'
                         )""",
                    (now, root_id, normalized, now, group_id, group_id),
                )
                conn.execute(
                    """UPDATE vault_shares SET status = 'expired', updated_at = ?
                       WHERE vault_id = ? AND email = ? AND status = 'waiting'
                         AND expires_at <= ?
                         AND EXISTS (
                             SELECT 1 FROM vault_shares
                             WHERE id = ? AND group_id = ? AND status = 'waiting'
                         )""",
                    (now, root_id, normalized, now, group_id, group_id),
                )
                conn.execute(
                    """INSERT INTO vault_shares
                       (id, vault_id, email, role, status, invited_by,
                        created_at, updated_at, expires_at, group_id)
                       SELECT ?, ?, ?, ?, 'waiting', ?, ?, ?, ?, ?
                       WHERE EXISTS (
                           SELECT 1 FROM vault_shares
                           WHERE id = ? AND group_id = ? AND status = 'waiting'
                       ) AND NOT EXISTS (
                           SELECT 1 FROM vault_shares
                           WHERE vault_id = ? AND email = ? AND status = 'waiting'
                       ) AND NOT EXISTS (
                           SELECT 1 FROM users AS u
                           JOIN vaults AS v ON v.owner_id = u.id
                           WHERE v.id = ? AND u.email = ?
                       ) AND NOT EXISTS (
                           SELECT 1 FROM vault_shares AS s
                           JOIN users AS u ON u.id = s.user_id
                           WHERE s.vault_id = ? AND u.email = ?
                             AND s.status = 'active'
                       )""",
                    (
                        secrets.token_hex(16),
                        root_id,
                        normalized,
                        granted_role,
                        actor_id,
                        now,
                        now,
                        expires_at,
                        group_id,
                        group_id,
                        group_id,
                        root_id,
                        normalized,
                        root_id,
                        normalized,
                        root_id,
                        normalized,
                    ),
                )
            # Audit the authorized invitation request uniformly, including no-ops.
            # The event exposes only the vault and requested role, never the email.
            self._audit.record(
                conn, action="share.invited", actor_user_id=actor_id,
                device_session_id=session_id, target_type="vault", target_id=vault_id,
                details={"role": str(granted_role)},
            )

    def grant_companions(
        self,
        actor_id: str,
        session_id: str,
        lead_root_id: str,
        root_ids: Sequence[str],
    ) -> None:
        now_value = self._clock.now()
        now = format_utc(now_value)
        notifications: list[tuple[str, int]] = []
        with self._db.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            companions = self._validated_companions(
                conn,
                actor_id,
                lead_root_id,
                root_ids,
            )
            companion_ids = [root["id"] for root in companions]
            before = capture_access(conn, companion_ids)
            self._link_companions(conn, lead_root_id, companions, now)
            grantees = conn.execute(
                """SELECT s.user_id, s.email, s.role
                   FROM vault_shares AS s
                   WHERE s.vault_id = ? AND s.status = 'active'
                     AND s.user_id IS NOT NULL
                   ORDER BY s.user_id""",
                (lead_root_id,),
            ).fetchall()
            for grantee in grantees:
                role = VaultRole(grantee["role"])
                for root_id in companion_ids:
                    existing = conn.execute(
                        """SELECT id, role FROM vault_shares
                           WHERE vault_id = ? AND user_id = ?
                             AND status = 'active'""",
                        (root_id, grantee["user_id"]),
                    ).fetchone()
                    held = policy.vault_role(conn, grantee["user_id"], root_id)
                    held_roles = ([] if held is None else [held]) + (
                        [] if existing is None else [VaultRole(existing["role"])]
                    )
                    if (
                        held_roles
                        and max(policy._ROLE_RANK[item] for item in held_roles)
                        >= policy._ROLE_RANK[role]
                    ):
                        continue
                    if existing is None:
                        conn.execute(
                            """INSERT INTO vault_shares
                               (id, vault_id, user_id, email, role, status,
                                invited_by, created_at, updated_at, expires_at)
                               VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)""",
                            (
                                secrets.token_hex(16),
                                root_id,
                                grantee["user_id"],
                                grantee["email"],
                                role,
                                actor_id,
                                now,
                                now,
                                format_utc(now_value + INVITATION_TTL),
                            ),
                        )
                    else:
                        conn.execute(
                            """UPDATE vault_shares SET role = ?, updated_at = ?
                               WHERE id = ?""",
                            (role, now, existing["id"]),
                        )
            notifications = apply_access_change(
                conn,
                before,
                capture_access(conn, companion_ids),
                now,
                self._account_events,
            )
        self._account_events.publish_many(notifications)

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
            rows = conn.execute(
                _INVITATIONS + " ORDER BY s.created_at, s.id",
                (user_id, format_utc(self._clock.now())),
            ).fetchall()
            by_group: dict[str, list[sqlite3.Row]] = {}
            for row in rows:
                if row["group_id"] is not None:
                    by_group.setdefault(row["group_id"], []).append(row)
            invitations = []
            for row in rows:
                if row["group_id"] is not None and row["id"] != row["group_id"]:
                    continue
                companion_rows = [] if row["group_id"] is None else [
                    member
                    for member in by_group.get(row["group_id"], [])
                    if member["id"] != row["id"]
                ]
                companions = [
                    CompanionView(
                        member["vault_id"],
                        member["vault_name"],
                        member["vault_kind"],
                    )
                    for member in sorted(
                        companion_rows,
                        key=lambda member: member["vault_id"],
                    )
                ]
                invitations.append(Invitation(
                    row["id"],
                    row["vault_id"],
                    row["vault_name"],
                    row["from_name"],
                    VaultRole(row["role"]),
                    row["created_at"],
                    companions,
                ))
            return invitations

    def _answer(self, user_id: str, session_id: str, invitation_id: str,
                status: Literal["active", "declined"]) -> Vault | None:
        now = format_utc(self._clock.now())
        notifications: list[tuple[str, int]] = []
        with self._db.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute(_INVITATIONS + " AND s.id = ?", (user_id, now, invitation_id)).fetchone()
            if row is None:
                raise NotVisible()
            if row["group_id"] is None:
                rows = [row]
                lead = row
            else:
                rows = conn.execute(
                    _INVITATIONS
                    + " AND s.group_id = ? ORDER BY CASE WHEN s.id = ? THEN 0 ELSE 1 END, s.vault_id",
                    (user_id, now, row["group_id"], row["group_id"]),
                ).fetchall()
                count = conn.execute(
                    """SELECT count(*) FROM vault_shares
                       WHERE group_id = ? AND status = 'waiting'
                         AND expires_at > ?""",
                    (row["group_id"], now),
                ).fetchone()[0]
                if len(rows) != count:
                    raise NotVisible()
                lead = next(
                    (member for member in rows if member["id"] == row["group_id"]),
                    None,
                )
                if lead is None:
                    raise NotVisible()
            root_ids = [member["vault_id"] for member in rows]
            before = capture_access(conn, root_ids)
            for member in rows:
                conn.execute(
                    """UPDATE vault_shares
                       SET user_id = ?, status = ?, updated_at = ?
                       WHERE id = ?""",
                    (user_id, status, now, member["id"]),
                )
                self._audit_change(
                    conn,
                    "accepted" if status == "active" else "declined",
                    user_id,
                    session_id,
                    member,
                )
            if status == "active":
                policy.require(conn, user_id, lead["vault_id"], Permission.READ)
                role = policy.vault_role(conn, user_id, lead["vault_id"])
                assert role is not None  # required above, in the same transaction
                result = Vault(
                    lead["vault_id"],
                    lead["vault_name"],
                    role,
                    lead["owner_name"],
                )
            else:
                result = None
            notifications = apply_access_change(
                conn,
                before,
                capture_access(conn, root_ids),
                now,
                self._account_events,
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
