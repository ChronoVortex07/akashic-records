"""Transactional whole-vault invitations and membership changes."""

from __future__ import annotations

import secrets
import sqlite3
from collections.abc import Sequence
from datetime import datetime, timedelta
from itertools import batched
from time import monotonic
from typing import Literal

from knowledge_api.accounts.email import normalize_email
from knowledge_api.audit import AuditLog
from knowledge_api.clock import Clock, format_utc
from knowledge_api.db import Database
from knowledge_api.errors import ApiError, ErrorCode

from . import policy
from .access_change import apply_access_change, capture_access
from .account_feed import AccountFeedCoordinator, AccountFeedNotification
from .models import (
    CompanionView,
    Invitation,
    PendingInvitation,
    PeopleView,
    Person,
    Vault,
)
from .policy import NotVisible, Permission, VaultRole
from .sync_client import SyncClient, SyncUnavailable

INVITATION_TTL = timedelta(days=30)
_LEAVE_TIMEOUT = 3.0
_FLUSH_BATCH_SIZE = 1024

# Both listing and answering use the same primary-email and active-account gate.
_INVITATIONS = """SELECT s.*, v.name AS vault_name, v.kind AS vault_kind,
                         v.parent_root_id AS vault_parent_root_id,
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


def _chain_live(conn: sqlite3.Connection, vault_id: str) -> bool:
    """A trashed ancestor hides an invitation exactly as a trashed root does."""
    return all(row["deleted_at"] is None for row in policy.root_chain(conn, vault_id))


def _inherited_role(conn: sqlite3.Connection, vault_id: str, user_id: str) -> VaultRole | None:
    row = conn.execute("SELECT parent_root_id FROM vaults WHERE id = ?", (vault_id,)).fetchone()
    if row is None or row["parent_root_id"] is None:
        return None
    return policy.vault_role(conn, user_id, row["parent_root_id"])


def _role_inherited() -> ApiError:
    return ApiError(409, ErrorCode.ROLE_INHERITED, "Access from a folder above")


def _leave_remaining(deadline: float) -> float:
    remaining = deadline - monotonic()
    if remaining <= 0:
        raise SyncUnavailable()
    return remaining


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
        *,
        sync_client: SyncClient | None = None,
    ) -> None:
        self._db = db
        self._audit = audit
        self._clock = clock
        self._account_events = account_events or AccountFeedCoordinator()
        self._sync_client = sync_client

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
                   ON CONFLICT(root_id) DO NOTHING""",
                (root["id"], lead_root_id, now),
            )

    @staticmethod
    def _record_coverage(
        conn: sqlite3.Connection,
        lead_share_id: str,
        companion_share_id: str,
    ) -> None:
        conn.execute(
            """INSERT INTO companion_coverage(lead_share_id, companion_share_id)
               VALUES (?, ?)
               ON CONFLICT(lead_share_id, companion_share_id) DO NOTHING""",
            (lead_share_id, companion_share_id),
        )

    @staticmethod
    def _uncovered_companions(
        conn: sqlite3.Connection, lead_share_id: str, *, cascade: bool = False,
    ) -> list[sqlite3.Row]:
        """List direct losses, or follow both selections and their suppliers transitively."""
        # UNION visits each share once, including when a cycle leads back to the
        # requested share. Only proven companion grants can enter the cascade.
        candidates = conn.execute(
            """WITH RECURSIVE affected(id, user_id) AS (
                   SELECT id, user_id FROM vault_shares WHERE id = :lead AND status = 'active'
                   UNION
                   SELECT member.id, member.user_id
                   FROM affected
                   JOIN companion_coverage AS c ON c.lead_share_id = affected.id
                   JOIN vault_shares AS member ON member.id = c.companion_share_id
                   WHERE (:cascade OR affected.id = :lead)
                     AND member.user_id = affected.user_id AND member.status = 'active'
                     AND member.grant_origin = 'companion'
               )
               SELECT member.* FROM affected JOIN vault_shares AS member ON member.id = affected.id
               WHERE member.id <> :lead
               ORDER BY member.vault_id""",
            {"lead": lead_share_id, "cascade": cascade},
        ).fetchall()
        if not candidates:
            return []

        # Trace incoming edges to possible sources of support, including paths
        # through companions outside the affected set. Never cross the ending share.
        user_id = candidates[0]["user_id"]
        seen = {row["id"] for row in candidates}
        pending = list(seen)
        supplies: dict[str, list[str]] = {}
        roots: dict[str, str] = {}
        sources: set[str] = set()
        while pending:
            member_id = pending.pop()
            suppliers = conn.execute(
                """SELECT s.id, s.vault_id, s.grant_origin FROM companion_coverage AS c
                   JOIN vault_shares AS s ON s.id = c.lead_share_id
                   WHERE c.companion_share_id = ? AND s.id <> ?
                     AND s.user_id = ? AND s.status = 'active'""",
                (member_id, lead_share_id, user_id),
            )
            for supplier in suppliers:
                share_id = supplier["id"]
                supplies.setdefault(share_id, []).append(member_id)
                roots[share_id] = supplier["vault_id"]
                if not cascade or supplier["grant_origin"] != "companion":
                    sources.add(share_id)
                elif share_id not in seen:
                    seen.add(share_id)
                    pending.append(share_id)

        # Propagate from surviving grants only. A cycle cannot support itself,
        # and a trashed ancestor can hide an otherwise active supplier.
        supported: set[str] = set()
        pending = list(sources)
        while pending:
            share_id = pending.pop()
            if share_id not in supplies or policy.vault_role(conn, user_id, roots[share_id]) is None:
                continue
            for member_id in supplies[share_id]:
                if member_id not in supported:
                    supported.add(member_id)
                    if cascade:
                        pending.append(member_id)
        return [row for row in candidates if row["id"] not in supported]

    @staticmethod
    def _expire_waiting(
        conn: sqlite3.Connection,
        vault_id: str,
        email: str,
        now: str,
    ) -> None:
        conn.execute(
            """INSERT INTO audit_events
               (at, actor_user_id, device_session_id, action, target_type,
                target_id, details_json)
               SELECT ?, NULL, NULL, 'share.expired', 'share', id,
                      json_object('role', role, 'vault_id', vault_id)
               FROM vault_shares
               WHERE vault_id = ? AND email = ? AND status = 'waiting'
                 AND expires_at <= ?""",
            (now, vault_id, email, now),
        )
        conn.execute(
            """UPDATE vault_shares SET status = 'expired', updated_at = ?
               WHERE vault_id = ? AND email = ? AND status = 'waiting'
                 AND expires_at <= ?""",
            (now, vault_id, email, now),
        )

    @staticmethod
    def _recipient_state(
        conn: sqlite3.Connection,
        lead_root_id: str,
        email: str,
    ) -> sqlite3.Row:
        return conn.execute(
            """WITH recipient AS (
                   SELECT id FROM users WHERE email = ? LIMIT 1
               ), waiting AS (
                   SELECT id, group_id, role, expires_at
                   FROM vault_shares
                   WHERE vault_id = ? AND email = ? AND status = 'waiting'
                   LIMIT 1
               ), active AS (
                   SELECT s.id, s.user_id, s.role
                   FROM vault_shares AS s
                   JOIN users AS u ON u.id = s.user_id
                   WHERE s.vault_id = ? AND u.email = ?
                     AND s.status = 'active'
                   LIMIT 1
               )
               SELECT EXISTS (
                          SELECT 1 FROM vaults AS v
                          JOIN users AS u ON u.id = v.owner_id
                          WHERE v.id = ? AND u.email = ?
                      ) AS is_owner,
                      (SELECT id FROM recipient) AS recipient_user_id,
                      (SELECT id FROM waiting) AS waiting_id,
                      (SELECT group_id FROM waiting) AS waiting_group_id,
                      (SELECT role FROM waiting) AS waiting_role,
                      (SELECT expires_at FROM waiting) AS waiting_expires_at,
                      (SELECT id FROM active) AS active_id,
                      (SELECT user_id FROM active) AS active_user_id,
                      (SELECT role FROM active) AS active_role""",
            (
                email,
                lead_root_id,
                email,
                lead_root_id,
                email,
                lead_root_id,
                email,
            ),
        ).fetchone()

    @staticmethod
    def _companion_state(
        conn: sqlite3.Connection,
        root_id: str,
        email: str,
        user_id: str,
    ) -> sqlite3.Row:
        return conn.execute(
            """SELECT
                   (SELECT id FROM vault_shares
                    WHERE vault_id = ? AND email = ? AND status = 'waiting'
                    LIMIT 1) AS waiting_id,
                   (SELECT id FROM vault_shares
                    WHERE vault_id = ? AND user_id = ? AND status = 'active'
                    LIMIT 1) AS active_id,
                   (SELECT role FROM vault_shares
                    WHERE vault_id = ? AND user_id = ? AND status = 'active'
                    LIMIT 1) AS active_role""",
            (root_id, email, root_id, user_id, root_id, user_id),
        ).fetchone()

    @staticmethod
    def _holds_at_least(
        held: VaultRole | None,
        direct_role: str | None,
        needed: VaultRole,
    ) -> bool:
        roles = ([] if held is None else [held]) + (
            [] if direct_role is None else [VaultRole(direct_role)]
        )
        return bool(roles) and max(
            policy._ROLE_RANK[role] for role in roles
        ) >= policy._ROLE_RANK[needed]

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
        notifications: list[tuple[str, int]] = []
        with self._db.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            companions = self._validated_companions(
                conn,
                actor_id,
                vault_id,
                with_roots,
            )
            # Keep the 3A no-companion path fixed for every recipient. The grouped
            # path also uses the same statements for an unknown or known email;
            # only an actual lead collision selects different write behavior.
            # Expired blockers get the same ids/role-only maintenance audit.
            self._expire_waiting(conn, vault_id, normalized, now)
            if not companions:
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
                     vault_id, normalized, vault_id, normalized,
                     vault_id, normalized),
                )
            else:
                state = self._recipient_state(conn, vault_id, normalized)
                if not state["is_owner"]:
                    if state["waiting_id"] is not None:
                        lead_share_id = state["waiting_id"]
                        group_id = state["waiting_group_id"] or lead_share_id
                        if state["waiting_group_id"] is None:
                            conn.execute(
                                "UPDATE vault_shares SET group_id = id WHERE id = ?", (lead_share_id,),
                            )
                        group_role = VaultRole(state["waiting_role"])
                        group_expires_at = state["waiting_expires_at"]
                        mode = "waiting"
                    elif state["active_id"] is not None:
                        lead_share_id = state["active_id"]
                        group_role = VaultRole(state["active_role"])
                        group_expires_at = expires_at
                        mode = "active"
                    else:
                        lead_share_id = group_id
                        group_role = granted_role
                        group_expires_at = expires_at
                        mode = "new"
                        conn.execute(
                            """INSERT INTO vault_shares
                               (id, vault_id, email, role, status, invited_by,
                                created_at, updated_at, expires_at, group_id)
                               VALUES (?, ?, ?, ?, 'waiting', ?, ?, ?, ?, ?)""",
                            (group_id, vault_id, normalized, group_role, actor_id,
                             now, now, group_expires_at, group_id),
                        )

                    recipient_id = (
                        state["active_user_id"]
                        if mode == "active"
                        else state["recipient_user_id"]
                    )
                    recipient_key = recipient_id or ""
                    companion_ids = [root["id"] for root in companions]
                    before = (
                        capture_access(conn, companion_ids)
                        if mode == "active"
                        else {}
                    )
                    for root in companions:
                        root_id = root["id"]
                        self._expire_waiting(conn, root_id, normalized, now)
                        companion_state = self._companion_state(
                            conn,
                            root_id,
                            normalized,
                            recipient_key,
                        )
                        held = policy.vault_role(conn, recipient_key, root_id)
                        if (
                            companion_state["waiting_id"] is not None
                            or self._holds_at_least(
                                held,
                                companion_state["active_role"],
                                group_role,
                            )
                        ):
                            # An already-held or pending direct grant can have multiple
                            # suppliers. Inheritance alone has no membership to cover.
                            member_id = companion_state["active_id"] or companion_state["waiting_id"]
                            if member_id is not None:
                                self._record_coverage(conn, lead_share_id, member_id)
                            continue
                        if mode == "active":
                            member_id = companion_state["active_id"]
                            if member_id is None:
                                member_id = secrets.token_hex(16)
                                conn.execute(
                                    """INSERT INTO vault_shares
                                       (id, vault_id, user_id, email, role,
                                        status, invited_by, created_at,
                                        updated_at, expires_at, grant_origin)
                                       VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, 'companion')""",
                                    (
                                        member_id,
                                        root_id,
                                        recipient_id,
                                        normalized,
                                        group_role,
                                        actor_id,
                                        now,
                                        now,
                                        expires_at,
                                    ),
                                )
                            else:
                                conn.execute(
                                    """UPDATE vault_shares
                                       SET role = ?, updated_at = ?
                                       WHERE id = ?""",
                                    (group_role, now, member_id),
                                )
                        else:
                            member_id = secrets.token_hex(16)
                            conn.execute(
                                """INSERT INTO vault_shares
                                   (id, vault_id, email, role, status,
                                    invited_by, created_at, updated_at,
                                    expires_at, group_id, grant_origin)
                                   VALUES (?, ?, ?, ?, 'waiting', ?, ?, ?, ?, ?, 'companion')""",
                                (
                                    member_id,
                                    root_id,
                                    normalized,
                                    group_role,
                                    actor_id,
                                    now,
                                    now,
                                    group_expires_at,
                                    group_id,
                                ),
                            )
                        self._record_coverage(conn, lead_share_id, member_id)
                        self._link_companions(conn, vault_id, [root], now)
                    if mode == "active":
                        notifications = apply_access_change(
                            conn,
                            before,
                            capture_access(conn, companion_ids),
                            now,
                            self._account_events,
                        )
            # Audit the authorized invitation request uniformly, including no-ops.
            # The event exposes only the vault and requested role, never the email.
            self._audit.record(
                conn, action="share.invited", actor_user_id=actor_id,
                device_session_id=session_id, target_type="vault", target_id=vault_id,
                details={"role": str(granted_role)},
            )
        self._account_events.publish_many(notifications)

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
                """SELECT s.id, s.user_id, s.email, s.role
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
                    if existing is not None:
                        self._record_coverage(conn, grantee["id"], existing["id"])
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
                        member_id = secrets.token_hex(16)
                        conn.execute(
                            """INSERT INTO vault_shares
                               (id, vault_id, user_id, email, role, status,
                                invited_by, created_at, updated_at, expires_at, grant_origin)
                               VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, 'companion')""",
                            (
                                member_id,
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
                        self._record_coverage(conn, grantee["id"], member_id)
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
            if row["group_id"] is not None and row["id"] == row["group_id"]:
                rows = conn.execute(
                    """SELECT * FROM vault_shares
                       WHERE group_id = ? AND status = 'waiting'
                       ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END, vault_id""",
                    (row["group_id"], row["id"]),
                ).fetchall()
            else:
                rows = [row]
            for member in rows:
                conn.execute(
                    """UPDATE vault_shares
                       SET status = 'withdrawn', updated_at = ?
                       WHERE id = ?""",
                    (now, member["id"]),
                )
                self._audit_change(
                    conn,
                    "withdrawn",
                    actor_id,
                    session_id,
                    member,
                )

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
                        created_at, updated_at, expires_at, grant_origin)
                       SELECT ?, ?, id, email, ?, 'active', ?, ?, ?, ?, 'independent'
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

    @staticmethod
    def _ending_rows(conn: sqlite3.Connection, lead: sqlite3.Row) -> list[sqlite3.Row]:
        # Inheritance affects the final role, never the lifetime of a direct grant.
        return [lead, *ShareService._uncovered_companions(conn, lead["id"], cascade=True)]

    @classmethod
    def _require_ending_rows(cls, conn: sqlite3.Connection, vault_id: str, user_id: str) -> list[sqlite3.Row]:
        row = cls._member(conn, vault_id, user_id)
        if row is None:
            if _inherited_role(conn, vault_id, user_id) is not None:
                raise _role_inherited()
            raise NotVisible()
        return cls._ending_rows(conn, row)

    @classmethod
    def _leave_scope(
        cls, conn: sqlite3.Connection, user_id: str, vault_id: str,
        *, ending_rows: list[sqlite3.Row] | None = None,
    ) -> tuple[str, tuple[str, ...], tuple[str, ...]]:
        policy.require(conn, user_id, vault_id, Permission.READ)
        rows = cls._require_ending_rows(conn, vault_id, user_id)
        if ending_rows is not None:
            # Reuse this exact cascade for identity checks and the final mutation.
            ending_rows.extend(rows)
        roots = {row["vault_id"] for row in rows}
        for root in tuple(roots):
            roots.update(policy.descendant_roots(conn, root))
        root_ids = tuple(sorted(roots))
        notes = []
        for batch in batched(root_ids, 500):
            placeholders = ", ".join("?" for _ in batch)
            notes.extend(row["id"] for row in conn.execute(
                f"""SELECT id FROM nodes WHERE vault_id IN ({placeholders})
                    AND kind = 'note' AND deleted_at IS NULL AND mount_root_id IS NULL""",
                batch,
            ))
        return rows[0]["id"], root_ids, tuple(sorted(notes))

    def _flush_leave_notes(self, note_ids: tuple[str, ...], deadline: float) -> None:
        if not note_ids:
            return
        client = self._sync_client
        if client is None:
            raise SyncUnavailable()

        if len(note_ids) > _FLUSH_BATCH_SIZE:
            for batch in batched(note_ids, _FLUSH_BATCH_SIZE):
                client.flush_dirty(batch, timeout=_leave_remaining(deadline))
        # Only the relay can see an edit to an earlier batch while a later
        # one was storing. Its last dirty check must cover all notes together.
        client.flush_dirty(note_ids, timeout=_leave_remaining(deadline))

    def _end_membership(
        self, conn: sqlite3.Connection, actor_id: str, session_id: str,
        rows: Sequence[sqlite3.Row], status: Literal["removed", "left"],
    ) -> list[AccountFeedNotification]:
        now = format_utc(self._clock.now())
        root_ids = [member["vault_id"] for member in rows]
        before = capture_access(conn, root_ids)
        for member in rows:
            conn.execute(
                "UPDATE vault_shares SET status = ?, updated_at = ? WHERE id = ?",
                (status, now, member["id"]),
            )
            self._audit_change(conn, status, actor_id, session_id, member)
        return apply_access_change(
            conn, before, capture_access(conn, root_ids), now, self._account_events,
        )

    def remove(self, actor_id: str, session_id: str, vault_id: str, user_id: str) -> None:
        with self._db.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            policy.require(conn, actor_id, vault_id, Permission.SHARE)
            rows = self._require_ending_rows(conn, vault_id, user_id)
            notifications = self._end_membership(conn, actor_id, session_id, rows, "removed")
        self._account_events.publish_many(notifications)

    def leave(self, user_id: str, session_id: str, vault_id: str) -> None:
        def identities(rows: Sequence[sqlite3.Row]) -> tuple[tuple[str, str], ...]:
            return tuple((row["vault_id"], row["id"]) for row in rows)

        deadline = monotonic() + _LEAVE_TIMEOUT
        initial: list[sqlite3.Row] = []
        with self._db.connect() as conn:
            conn.execute("BEGIN")
            scope = self._leave_scope(conn, user_id, vault_id, ending_rows=initial)

        # The relay calls DocumentService.store, which needs its own SQLite writer.
        _, _, note_ids = scope
        self._flush_leave_notes(note_ids, deadline)

        current: list[sqlite3.Row] = []
        with self._db.connect() as conn:
            # SQLite's default writer wait alone exceeds the entire Leave budget.
            wait_ms = int(_leave_remaining(deadline) * 1000)
            conn.execute(f"PRAGMA busy_timeout = {wait_ms}")
            try:
                conn.execute("BEGIN IMMEDIATE")
            except sqlite3.OperationalError as exc:
                if exc.sqlite_errorcode == sqlite3.SQLITE_BUSY:
                    raise SyncUnavailable() from exc
                raise
            checked = self._leave_scope(conn, user_id, vault_id, ending_rows=current)
            if checked != scope or identities(current) != identities(initial):
                raise SyncUnavailable()
            _leave_remaining(deadline)
            notifications = self._end_membership(conn, user_id, session_id, current, "left")
            _leave_remaining(deadline)
        self._account_events.publish_many(notifications)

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

    def my_invitations(self, user_id: str, client_revision: int = 7) -> list[Invitation]:
        with self._db.connect() as conn:
            conn.execute("BEGIN")
            rows = [
                row for row in conn.execute(
                    _INVITATIONS + " ORDER BY s.created_at, s.id",
                    (user_id, format_utc(self._clock.now())),
                ).fetchall()
                # Revision 6 and below never sees a nested root (C7).
                if (client_revision >= 7 or row["vault_parent_root_id"] is None)
                and _chain_live(conn, row["vault_id"])
            ]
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

    @staticmethod
    def _merge_coverage(
        conn: sqlite3.Connection, waiting_id: str, active_id: str,
    ) -> None:
        # A colliding member can supply other grants and have suppliers of its own.
        # Move both sets to the survivor, dropping only duplicate edges.
        conn.execute(
            """UPDATE OR IGNORE companion_coverage SET lead_share_id = ?
               WHERE lead_share_id = ?""",
            (active_id, waiting_id),
        )
        conn.execute(
            """UPDATE OR IGNORE companion_coverage SET companion_share_id = ?
               WHERE companion_share_id = ?""",
            (active_id, waiting_id),
        )
        conn.execute(
            "DELETE FROM companion_coverage WHERE lead_share_id = ? OR companion_share_id = ?",
            (waiting_id, waiting_id),
        )

    def _answer(self, user_id: str, session_id: str, invitation_id: str,
                status: Literal["active", "declined"]) -> Vault | None:
        now = format_utc(self._clock.now())
        notifications: list[tuple[str, int]] = []
        with self._db.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute(_INVITATIONS + " AND s.id = ?", (user_id, now, invitation_id)).fetchone()
            if row is None or not _chain_live(conn, row["vault_id"]):
                raise NotVisible()
            if row["group_id"] is None:
                rows = [row]
                lead = row
            else:
                lead = conn.execute(
                    _INVITATIONS + " AND s.id = ?", (user_id, now, row["group_id"]),
                ).fetchone()
                if lead is None or not _chain_live(conn, lead["vault_id"]):
                    raise NotVisible()
                # Answer every waiting member, including trashed chains: the batch restores it already
                # answered. The access diff stays silent for those chains until they become visible.
                rows = conn.execute(
                    """SELECT * FROM vault_shares WHERE group_id = ? AND status = 'waiting'
                       ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END, vault_id""",
                    (row["group_id"], row["group_id"]),
                ).fetchall()
                if any(member["email"] != lead["email"] for member in rows):
                    raise NotVisible()
            root_ids = [member["vault_id"] for member in rows]
            before = capture_access(conn, root_ids)
            for member in rows:
                member_status = status
                active = None
                if status == "active":
                    active = conn.execute(
                        """SELECT id, role FROM vault_shares
                           WHERE vault_id = ? AND user_id = ? AND status = 'active'""",
                        (member["vault_id"], user_id),
                    ).fetchone()
                if active is not None:
                    self._merge_coverage(conn, member["id"], active["id"])
                    active_role = VaultRole(active["role"])
                    invited_role = VaultRole(member["role"])
                    if policy._ROLE_RANK[active_role] < policy._ROLE_RANK[invited_role]:
                        conn.execute(
                            """UPDATE vault_shares
                               SET role = ?, updated_at = ? WHERE id = ?""",
                            (invited_role, now, active["id"]),
                        )
                    member_status = "removed"
                conn.execute(
                    """UPDATE vault_shares
                       SET user_id = ?, status = ?, updated_at = ?
                       WHERE id = ?""",
                    (user_id, member_status, now, member["id"]),
                )
                self._audit_change(
                    conn,
                    "accepted" if status == "active" else "declined",
                    user_id,
                    session_id,
                    member,
                )
            if status == "active":
                # Only the invitation's lead was accepted in its own right. The
                # unique active grant may be a survivor with its own coverage.
                conn.execute(
                    """UPDATE vault_shares SET grant_origin = 'independent'
                       WHERE vault_id = ? AND user_id = ? AND status = 'active'""",
                    (lead["vault_id"], user_id),
                )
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
