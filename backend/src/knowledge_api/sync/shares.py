"""Transactional whole-vault invitations and membership changes."""

from __future__ import annotations

import json
import secrets
import sqlite3
from collections.abc import Sequence
from datetime import datetime, timedelta
from functools import cache
from itertools import batched
from time import monotonic
from typing import Literal, NamedTuple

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


def _require_reshare(conn: sqlite3.Connection, actor_id: str, root_id: str) -> sqlite3.Row:
    """Require a direct manager grant on the item itself, unless owned."""
    policy.require(conn, actor_id, root_id, Permission.SHARE)
    root = conn.execute(
        """SELECT id, owner_id, kind FROM vaults
           WHERE id = :root AND (owner_id = :actor OR EXISTS (
               SELECT 1 FROM vault_shares
               WHERE vault_id = :root AND user_id = :actor AND status = 'active'
                 AND direct_role = 'manager'
           ))""",
        {"actor": actor_id, "root": root_id},
    ).fetchone()
    if root is None:
        raise NotVisible()
    return root


def _require_single_level(conn: sqlite3.Connection, lead_id: str, file_ids: Sequence[str]) -> None:
    """A file cannot be both a companion and a supplier, in either creation order."""
    # Placement alone can predate a grant. Conversely, a skipped selection
    # can cover an existing grant without creating a placement. A standalone
    # offer stored on a self-edge is neither kind of link. Check each direction
    # separately so SQLite can use both partial vault_shares indexes.
    if conn.execute(
        """WITH files(id) AS (SELECT value FROM json_each(:files))
           SELECT 1 FROM companions WHERE root_id = :lead OR lead_root_id IN files
           UNION ALL
           SELECT 1 FROM vault_shares AS member
           JOIN companion_coverage AS c ON c.companion_share_id = member.id
           JOIN vault_shares AS supplier ON supplier.id = c.lead_share_id
           WHERE member.vault_id = :lead AND (member.status = 'active' OR member.status = 'waiting')
             AND member.id <> supplier.id AND supplier.status IN ('active', 'waiting')
           UNION ALL
           SELECT 1 FROM files CROSS JOIN vault_shares AS supplier
           JOIN companion_coverage AS c ON c.lead_share_id = supplier.id
           JOIN vault_shares AS member ON member.id = c.companion_share_id
           WHERE supplier.vault_id = files.id AND (supplier.status = 'active' OR supplier.status = 'waiting')
             AND supplier.id <> member.id AND member.status IN ('active', 'waiting')
           LIMIT 1""",
        {"lead": lead_id, "files": json.dumps(list(file_ids))},
    ).fetchone():
        raise NotVisible()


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
        floor = None if role is VaultRole.OWNER else _inherited_role(conn, vault_id, row["user_id"])
        result.append({**dict(row), "role": role, "inherited": floor == role, "inherited_role": floor})
    return result


class _ShareChange(NamedTuple):
    share: sqlite3.Row
    remaining_role: VaultRole | None  # None ends the direct membership.


class _MergedOffer(NamedTuple):
    active: sqlite3.Row | None
    contribution: VaultRole
    independent_role: VaultRole | None  # None preserves the survivor's origin and saved role.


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
        lead = _require_reshare(conn, actor_id, lead_root_id)
        companions = []
        for root_id in dict.fromkeys(root_ids):
            if root_id == lead_root_id:
                raise NotVisible()
            root = _require_reshare(conn, actor_id, root_id)
            if root["kind"] != "file" or root["owner_id"] != lead["owner_id"]:
                raise NotVisible()
            companions.append(root)
        if companions:
            _require_single_level(conn, lead_root_id, root_ids)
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
        conn: sqlite3.Connection, lead_share_id: str, companion_share_id: str, offered_role: VaultRole,
    ) -> None:
        # A skipped invitation or inherited access can leave the direct share
        # below the offer. A later raise by another supplier cannot count here.
        member = conn.execute(
            "SELECT role FROM vault_shares WHERE id = ?", (companion_share_id,),
        ).fetchone()
        role = min(offered_role, VaultRole(member["role"]), key=policy._ROLE_RANK.__getitem__)

        # Merging two invitations can collapse two selections onto the same pair.
        conn.execute(
            """INSERT INTO companion_coverage(lead_share_id, companion_share_id, role)
               VALUES (?, ?, ?)
               ON CONFLICT(lead_share_id, companion_share_id) DO UPDATE SET role = excluded.role
               WHERE excluded.role = 'manager' OR companion_coverage.role = 'viewer'""",
            (lead_share_id, companion_share_id, role),
        )

    @staticmethod
    def _limit_pending_coverage(conn: sqlite3.Connection, share_id: str, role: VaultRole) -> None:
        # A selection is provisional while either membership waits. If either
        # offer falls before acceptance, a later raise cannot restore it.
        conn.execute(
            """UPDATE companion_coverage AS c SET role = :role
               WHERE (c.companion_share_id = :share OR c.lead_share_id = :share)
                 AND (:role = 'viewer' OR c.role = 'manager')
                 AND EXISTS (
                     SELECT 1 FROM vault_shares
                     WHERE id IN (c.lead_share_id, c.companion_share_id) AND status = 'waiting'
                 )""",
            {"share": share_id, "role": role},
        )

    @classmethod
    def _merge_offer(
        cls, conn: sqlite3.Connection, user_id: str, vault_id: str, offered: VaultRole,
        *, waiting: sqlite3.Row | None = None, skipped: bool = False,
    ) -> _MergedOffer | None:
        """Bound one contribution before reconciling the group or moving any edges."""
        active = conn.execute(
            """SELECT id, role, independent_role, grant_origin FROM vault_shares
               WHERE vault_id = ? AND user_id = ? AND status = 'active'""",
            (vault_id, user_id),
        ).fetchone()
        rank = policy._ROLE_RANK.__getitem__
        saved = active["independent_role"] if active is not None else None
        limit = None
        if waiting is not None:
            # A pending offer carries later decisions, including when the original
            # supplier is gone. Older rows only recorded them on the survivor.
            limit = waiting["independent_role"] or saved
        elif skipped or cls._holds_at_least(policy.vault_role(conn, user_id, vault_id), None, offered):
            # Immediate offers have no intervening decision. A skipped selection
            # can only contribute what was actually granted directly.
            if active is None:
                return None
            limit = active["role"]

        contribution = min(offered, VaultRole(limit), key=rank) if limit else offered
        if waiting is not None and contribution != offered:
            # Include skipped selections and downstream files, even if another
            # supplier currently grants a higher role.
            cls._limit_pending_coverage(conn, waiting["id"], contribution)

        independent = waiting is not None and waiting["group_id"] in (None, waiting["id"])
        direct = contribution if independent else None
        if independent and active is not None:
            if active["grant_origin"] != "companion":
                direct = max(contribution, VaultRole(saved or active["role"]), key=rank)
            elif saved and rank(contribution) < rank(VaultRole(saved)):
                # Keep the higher promotion conditional. A file cannot select
                # itself, so a self-edge can hold its lower standalone offer.
                cls._record_coverage(conn, active["id"], active["id"], contribution)
                direct = None
        return _MergedOffer(active, contribution, direct)

    @staticmethod
    def _apply_to_survivor(
        conn: sqlite3.Connection, merge: _MergedOffer, contribution: VaultRole, now: str,
    ) -> bool:
        active = merge.active
        assert active is not None
        raised = policy._ROLE_RANK[contribution] > policy._ROLE_RANK[VaultRole(active["role"])]
        if raised:
            # A legacy row with no proven origin still has its original direct role.
            conn.execute(
                """UPDATE vault_shares
                   SET independent_role = CASE WHEN grant_origin = 'companion' THEN independent_role
                                               ELSE coalesce(independent_role, role) END,
                       role = ?, updated_at = ? WHERE id = ?""",
                (contribution, now, active["id"]),
            )
        if merge.independent_role is not None:
            conn.execute(
                """UPDATE vault_shares SET grant_origin = 'independent', independent_role = ?
                   WHERE id = ?""",
                (merge.independent_role, active["id"]),
            )
        return raised

    @staticmethod
    def _supported_roles(
        conn: sqlite3.Connection, members: Sequence[sqlite3.Row], user_id: str | None,
        *, excluding: str | None = None, waiting_group: str | None = None,
    ) -> dict[str, VaultRole]:
        """Propagate only roles backed by a surviving grant, even through cycles."""
        # Walk incoming edges first. Other pending groups cannot authorize this answer.
        shares = {member["id"]: member for member in members}
        pending = list(shares)
        supplies: dict[str, list[tuple[str, VaultRole]]] = {}
        standalone: dict[str, VaultRole] = {}
        while pending:
            member_id = pending.pop()
            for supplier in conn.execute(
                """SELECT s.*, c.role AS contribution FROM companion_coverage AS c
                   JOIN vault_shares AS s ON s.id = c.lead_share_id
                   WHERE c.companion_share_id = ? AND s.id IS NOT ?
                     AND ((s.status = 'active' AND s.user_id = ?)
                          OR (s.status = 'waiting' AND s.group_id = ?))""",
                (member_id, excluding, user_id, waiting_group),
            ):
                source = supplier["id"]
                if source == member_id:
                    # A file cannot select itself. This is the standalone offer
                    # accepted alongside a higher, supplier-dependent promotion.
                    standalone[source] = VaultRole(supplier["contribution"])
                    continue
                supplies.setdefault(source, []).append((member_id, VaultRole(supplier["contribution"])))
                if source not in shares:
                    shares[source] = supplier
                    pending.append(source)

        rank = policy._ROLE_RANK.__getitem__
        # On waiting rows independent_role is a ceiling for acceptance. It
        # cannot supply access or promote a selection during reconciliation.
        saved = {
            key: VaultRole(row["independent_role"]) for key, row in shares.items()
            if row["status"] == "active" and row["independent_role"]
        }
        # A beta.3 file keeps its own role when a supplier ends. Start at
        # that role so a higher contribution added after upgrade can still fall.
        # Fresh companions need a live path even with a saved role decision.
        roles = {
            key: VaultRole(row["legacy_role"] or saved.get(key) or row["role"])
            for key, row in shares.items() if row["legacy_role"] or row["grant_origin"] != "companion"
        }

        @cache
        def can_supply(source: str) -> bool:
            row = shares[source]
            return row["status"] != "active" or policy.vault_role(conn, row["user_id"], row["vault_id"]) is not None

        def propagate(supported: dict[str, VaultRole], *, origin: str | None = None) -> None:
            pending = list(supported)
            while pending:
                source = pending.pop()
                if source not in supplies or not can_supply(source):
                    continue
                for target, contribution in supplies[source]:
                    if target == origin:
                        continue  # A cycle back to the offer cannot support its own promotion.
                    member = shares[target]
                    role = min(supported[source], contribution, key=rank)
                    # An explicit file role counts only once a surviving path reaches
                    # the file. It cannot sustain a disconnected companion cycle.
                    if member["grant_origin"] == "companion" and target in saved:
                        role = max(role, saved[target], key=rank)
                    role = min(role, VaultRole(member["role"]), key=rank)
                    if target not in supported or rank(role) > rank(supported[target]):
                        supported[target] = role
                        pending.append(target)

        propagate(roles)
        # A live path already sustains more than the standalone offer. For
        # each other offer, propagate its own role to downstream files only.
        for origin in standalone.keys() - roles.keys():
            supported = {origin: standalone[origin]}
            propagate(supported, origin=origin)
            for target, role in supported.items():
                if target not in roles or rank(role) > rank(roles[target]):
                    roles[target] = role
        return roles

    @classmethod
    def _membership_changes(cls, conn: sqlite3.Connection, lead: sqlite3.Row) -> list[_ShareChange]:
        # Independent memberships can lose a role supplied by the ending grant
        # and in turn supply a lower role to companions of their own.
        candidates = conn.execute(
            """WITH RECURSIVE affected(id) AS (
                   SELECT :lead
                   UNION
                   SELECT member.id FROM affected
                   JOIN companion_coverage AS c ON c.lead_share_id = affected.id
                   JOIN vault_shares AS member ON member.id = c.companion_share_id
                   WHERE member.user_id = :user AND member.status = 'active'
               )
               SELECT member.* FROM affected JOIN vault_shares AS member ON member.id = affected.id
               WHERE member.id <> :lead ORDER BY member.vault_id""",
            {"lead": lead["id"], "user": lead["user_id"]},
        ).fetchall()
        roles = cls._supported_roles(conn, candidates, lead["user_id"], excluding=lead["id"])
        changes = [_ShareChange(lead, None)]
        for member in candidates:
            role = roles.get(member["id"])
            if role is None or policy._ROLE_RANK[role] < policy._ROLE_RANK[VaultRole(member["role"])]:
                changes.append(_ShareChange(member, role))
        return changes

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

    @classmethod
    def _grant_companion(
        cls, conn: sqlite3.Connection, lead_share_id: str, root_id: str, user_id: str,
        email: str, role: VaultRole, actor_id: str, now: str, expires_at: str, *, skipped: bool = False,
    ) -> bool:
        """Return whether the selection created or raised the direct share."""
        merge = cls._merge_offer(conn, user_id, root_id, role, skipped=skipped)
        if merge is None:
            return False
        if merge.active is None:
            changed = True
            member_id = secrets.token_hex(16)
            conn.execute(
                """INSERT INTO vault_shares
                   (id, vault_id, user_id, email, role, status, invited_by,
                    created_at, updated_at, expires_at, grant_origin)
                   VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, 'companion')""",
                (member_id, root_id, user_id, email, merge.contribution, actor_id, now, now, expires_at),
            )
        else:
            member_id = merge.active["id"]
            changed = cls._apply_to_survivor(conn, merge, merge.contribution, now)
        cls._record_coverage(conn, lead_share_id, member_id, merge.contribution)
        return changed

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
                        pending_id = companion_state["waiting_id"]
                        if mode == "active":
                            if pending_id is not None and companion_state["active_id"] is None:
                                self._record_coverage(conn, lead_share_id, pending_id, group_role)
                            elif self._grant_companion(
                                conn, lead_share_id, root_id, recipient_key, normalized,
                                group_role, actor_id, now, expires_at, skipped=pending_id is not None,
                            ):
                                self._link_companions(conn, vault_id, [root], now)
                            continue
                        held = policy.vault_role(conn, recipient_key, root_id)
                        if pending_id is not None or self._holds_at_least(
                            held, companion_state["active_role"], group_role,
                        ):
                            # An already-held or pending direct grant can have multiple
                            # suppliers. Inheritance alone has no membership to cover.
                            member_id = companion_state["active_id"] or pending_id
                            if member_id is not None:
                                self._record_coverage(conn, lead_share_id, member_id, group_role)
                            continue
                        member_id = secrets.token_hex(16)
                        # A fresh selection over an active grant postdates its
                        # saved role. Only a subsequent decision can cap it.
                        initial_limit = group_role if companion_state["active_id"] else None
                        conn.execute(
                            """INSERT INTO vault_shares
                               (id, vault_id, email, role, status, invited_by, created_at, updated_at,
                                expires_at, group_id, grant_origin, independent_role)
                               VALUES (?, ?, ?, ?, 'waiting', ?, ?, ?, ?, ?, 'companion', ?)""",
                            (member_id, root_id, normalized, group_role, actor_id, now, now,
                             group_expires_at, group_id, initial_limit),
                        )
                        self._record_coverage(conn, lead_share_id, member_id, group_role)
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
                    self._grant_companion(
                        conn, grantee["id"], root_id, grantee["user_id"], grantee["email"],
                        role, actor_id, now, format_utc(now_value + INVITATION_TTL),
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

    @staticmethod
    def _waiting_group(conn: sqlite3.Connection, group_id: str) -> list[sqlite3.Row]:
        rows = conn.execute(
            """SELECT * FROM vault_shares WHERE group_id = ? AND status = 'waiting'
               ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END, vault_id""",
            (group_id, group_id),
        ).fetchall()
        if not rows or any(row["email"] != rows[0]["email"] for row in rows):
            raise NotVisible()
        return rows

    def _reconcile_waiting(
        self, conn: sqlite3.Connection, rows: list[sqlite3.Row], actor_id: str, session_id: str, now: str,
    ) -> list[sqlite3.Row]:
        """Only selections reachable without another pending answer can activate."""
        recipient = conn.execute("SELECT id FROM users WHERE email = ?", (rows[0]["email"],)).fetchone()
        supported = self._supported_roles(
            conn, rows, recipient["id"] if recipient else None, waiting_group=rows[0]["group_id"],
        )
        retained = []
        for member in rows:
            role = supported.get(member["id"])
            if role is None:
                conn.execute(
                    "UPDATE vault_shares SET status = 'withdrawn', updated_at = ? WHERE id = ?",
                    (now, member["id"]),
                )
                self._audit_change(conn, "withdrawn", actor_id, session_id, member)
            else:
                if role != member["role"]:
                    self._limit_pending_coverage(conn, member["id"], role)
                    member = conn.execute(
                        "UPDATE vault_shares SET role = ?, updated_at = ? WHERE id = ? RETURNING *",
                        (role, now, member["id"]),
                    ).fetchone()
                    self._audit_change(conn, "role_changed", actor_id, session_id, member)
                retained.append(member)
        return retained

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
            if row["group_id"] is not None and row["id"] != row["group_id"]:
                remaining = self._waiting_group(conn, row["group_id"])
                self._reconcile_waiting(conn, remaining, actor_id, session_id, now)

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

    @staticmethod
    def _settle_standalone(conn: sqlite3.Connection, share_id: str, role: VaultRole) -> None:
        # A new explicit decision after acceptance, or loss of the last
        # supplier, leaves just one direct role on the surviving membership.
        if conn.execute(
            "DELETE FROM companion_coverage WHERE lead_share_id = ? AND companion_share_id = ?",
            (share_id, share_id),
        ).rowcount:
            conn.execute(
                "UPDATE vault_shares SET grant_origin = 'independent', independent_role = ? WHERE id = ?",
                (role, share_id),
            )

    def set_role(self, actor_id: str, session_id: str, vault_id: str, user_id: str, role: str) -> Person:
        granted_role = self._role(role)
        now = format_utc(self._clock.now())
        notifications: list[tuple[str, int]] = []
        with self._db.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            # A self-edit would otherwise turn temporary coverage into a direct role.
            _require_reshare(conn, actor_id, vault_id)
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
            # A supplier may already have moved the displayed role to the
            # requested value. Record the decision on both the membership and
            # older offers, even if the membership ends before acceptance.
            conn.execute(
                """UPDATE vault_shares SET independent_role = ?
                   WHERE vault_id = ? AND status = 'waiting'
                     AND email = (SELECT email FROM users WHERE id = ?)""",
                (granted_role, vault_id, user_id),
            )
            if row is None:
                # Inherited people already have access: a raise is active immediately.
                share_id = secrets.token_hex(16)
                conn.execute(
                    """INSERT INTO vault_shares
                       (id, vault_id, user_id, email, role, status, invited_by,
                        created_at, updated_at, expires_at, grant_origin, independent_role)
                       SELECT ?, ?, id, email, ?, 'active', ?, ?, ?, ?, 'independent', ?
                       FROM users WHERE id = ? AND status = 'active'""",
                    (share_id, vault_id, granted_role, actor_id, now, now,
                     format_utc(self._clock.now() + INVITATION_TTL), granted_role, user_id),
                )
                self._audit.record(
                    conn, action="share.raised", actor_user_id=actor_id,
                    device_session_id=session_id, target_type="share", target_id=share_id,
                    details={"vault_id": vault_id, "user_id": user_id, "old_role": str(inherited), "role": str(granted_role)},
                )
            else:
                if row["grant_origin"] == "companion" and row["independent_role"]:
                    self._settle_standalone(conn, row["id"], granted_role)
                # Even a promotion can be below an older contribution whose
                # supplier temporarily fell below its original offer.
                self._limit_pending_coverage(conn, row["id"], granted_role)
                conn.execute(
                    """UPDATE companion_coverage SET role = :role
                       WHERE companion_share_id = :member AND (:role = 'viewer' OR role = 'manager')
                         AND lead_share_id IN (SELECT id FROM vault_shares
                                               WHERE user_id = :user AND status = 'active')""",
                    {"member": row["id"], "user": user_id, "role": granted_role},
                )
                conn.execute(
                    """UPDATE vault_shares SET role = :role, updated_at = :now, independent_role = :role,
                              direct_role = CASE WHEN direct_role IS NOT NULL THEN :role END,
                              legacy_role = CASE WHEN legacy_role IS NOT NULL THEN :role END
                       WHERE id = :share""",
                    {"role": granted_role, "now": now, "share": row["id"]},
                )
                if row["role"] != granted_role:
                    self._audit.record(
                        conn, action="share.raised" if role_was_inherited else "share.role_changed",
                        actor_user_id=actor_id, device_session_id=session_id, target_type="share", target_id=row["id"],
                        details={"vault_id": vault_id, "user_id": user_id, "old_role": row["role"], "role": str(granted_role)},
                    )
            notifications = apply_access_change(
                conn, before, capture_access(conn, [vault_id]), now, self._account_events,
            )
            user = conn.execute("SELECT display_name, email FROM users WHERE id = ?", (user_id,)).fetchone()
            result = Person(user_id, user["display_name"], granted_role, user["email"])
        self._account_events.publish_many(notifications)
        return result

    @classmethod
    def _require_changes(cls, conn: sqlite3.Connection, vault_id: str, user_id: str) -> list[_ShareChange]:
        row = cls._member(conn, vault_id, user_id)
        if row is None:
            if _inherited_role(conn, vault_id, user_id) is not None:
                raise _role_inherited()
            raise NotVisible()
        return cls._membership_changes(conn, row)

    @classmethod
    def _leave_scope(
        cls, conn: sqlite3.Connection, user_id: str, vault_id: str,
        *, changes: list[_ShareChange] | None = None,
    ) -> tuple[str, tuple[str, ...], tuple[str, ...]]:
        policy.require(conn, user_id, vault_id, Permission.READ)
        affected = cls._require_changes(conn, vault_id, user_id)
        if changes is not None:
            # Reuse this exact cascade for identity checks and the final mutation.
            changes.extend(affected)
        roots = {change.share["vault_id"] for change in affected}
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
        return affected[0].share["id"], root_ids, tuple(sorted(notes))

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
        changes: Sequence[_ShareChange], status: Literal["removed", "left"],
    ) -> list[AccountFeedNotification]:
        now = format_utc(self._clock.now())
        root_ids = [change.share["vault_id"] for change in changes]
        before = capture_access(conn, root_ids)
        for member, role in changes:
            if role is not None:
                saved = member["independent_role"]
                if saved and policy._ROLE_RANK[role] < policy._ROLE_RANK[VaultRole(saved)]:
                    self._settle_standalone(conn, member["id"], role)
                self._limit_pending_coverage(conn, member["id"], role)
                conn.execute(
                    "UPDATE vault_shares SET role = ?, updated_at = ? WHERE id = ?",
                    (role, now, member["id"]),
                )
                self._audit.record(
                    conn, action="share.role_changed", actor_user_id=actor_id,
                    device_session_id=session_id, target_type="share", target_id=member["id"],
                    details={"vault_id": member["vault_id"], "user_id": member["user_id"],
                             "old_role": member["role"], "role": str(role)},
                )
                continue
            conn.execute(
                "UPDATE vault_shares SET status = ?, updated_at = ? WHERE id = ?",
                (status, now, member["id"]),
            )
            self._audit_change(conn, status, actor_id, session_id, member)
        return apply_access_change(
            conn, before, capture_access(conn, root_ids), now, self._account_events,
        )

    @classmethod
    def _move_raise_files_to_floor(cls, conn: sqlite3.Connection, vault_id: str, user_id: str) -> None:
        """Ending a raise under a folder keeps the files it shared on the folder's share (owner ruling 2026-12-24)."""
        row = cls._member(conn, vault_id, user_id)
        chain = policy.root_chain(conn, vault_id)
        if row is None or len(chain) < 2:
            return
        rank = policy._ROLE_RANK
        floor = None
        # The nearest ancestor share giving the highest role supplies the floor.
        for ancestor in chain[1:]:
            share = conn.execute(
                "SELECT id, role, vault_id FROM vault_shares WHERE vault_id = ? AND user_id = ? AND status = 'active'",
                (ancestor["id"], user_id),
            ).fetchone()
            if share is not None and (floor is None or rank[VaultRole(share["role"])] > rank[VaultRole(floor["role"])]):
                floor = share
        if floor is None:
            return
        for covered in conn.execute(
            """SELECT c.companion_share_id, c.role, s.vault_id FROM companion_coverage AS c
               JOIN vault_shares AS s ON s.id = c.companion_share_id
               WHERE c.lead_share_id = ? AND c.companion_share_id <> ?""",
            (row["id"], row["id"]),
        ).fetchall():
            # A file inside the folder already follows the folder's own grant.
            if any(link["id"] == floor["vault_id"] for link in policy.root_chain(conn, covered["vault_id"])):
                continue
            role = min(VaultRole(covered["role"]), VaultRole(floor["role"]), key=rank.__getitem__)
            cls._record_coverage(conn, floor["id"], covered["companion_share_id"], role)

    def remove(self, actor_id: str, session_id: str, vault_id: str, user_id: str) -> None:
        with self._db.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            policy.require(conn, actor_id, vault_id, Permission.SHARE)
            self._move_raise_files_to_floor(conn, vault_id, user_id)
            changes = self._require_changes(conn, vault_id, user_id)
            notifications = self._end_membership(conn, actor_id, session_id, changes, "removed")
        self._account_events.publish_many(notifications)

    def leave(self, user_id: str, session_id: str, vault_id: str) -> None:
        def identities(changes: Sequence[_ShareChange]) -> tuple[tuple[str, str, VaultRole | None], ...]:
            return tuple((row["vault_id"], row["id"], role) for row, role in changes)

        deadline = monotonic() + _LEAVE_TIMEOUT
        initial: list[_ShareChange] = []
        with self._db.connect() as conn:
            conn.execute("BEGIN")
            scope = self._leave_scope(conn, user_id, vault_id, changes=initial)

        # The relay calls DocumentService.store, which needs its own SQLite writer.
        _, _, note_ids = scope
        self._flush_leave_notes(note_ids, deadline)

        current: list[_ShareChange] = []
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
            checked = self._leave_scope(conn, user_id, vault_id, changes=current)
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
            people = [
                Person(r["user_id"], r["display_name"], VaultRole(r["role"]), r["email"] if privileged else None,
                       r["inherited"], r["inherited_role"] if privileged else None)
                for r in rows
            ]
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

    @classmethod
    def _merge_coverage(
        cls, conn: sqlite3.Connection, waiting_id: str, active_id: str,
    ) -> None:
        # Remap both directions. Duplicate edges keep their strongest contribution.
        edges = conn.execute(
            """DELETE FROM companion_coverage WHERE lead_share_id = ? OR companion_share_id = ?
               RETURNING lead_share_id, companion_share_id, role""",
            (waiting_id, waiting_id),
        ).fetchall()
        for lead, member, role in edges:
            cls._record_coverage(
                conn, active_id if lead == waiting_id else lead,
                active_id if member == waiting_id else member, VaultRole(role),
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
            lead = row
            if row["group_id"] is not None and row["id"] != row["group_id"]:
                lead = conn.execute(
                    _INVITATIONS + " AND s.id = ?", (user_id, now, row["group_id"]),
                ).fetchone()
                if lead is None or not _chain_live(conn, lead["vault_id"]):
                    raise NotVisible()

            # Answer every waiting member, including trashed chains. Bound every
            # edge before walking the group so member order cannot affect a grant.
            rows = [row] if row["group_id"] is None else self._waiting_group(conn, lead["id"])
            merges = {}
            if status == "active":
                for member in rows:
                    merge = self._merge_offer(
                        conn, user_id, member["vault_id"], VaultRole(member["role"]), waiting=member,
                    )
                    assert merge is not None
                    merges[member["id"]] = merge
            if row["group_id"] is not None:
                rows = self._reconcile_waiting(conn, rows, user_id, session_id, now)
            root_ids = [member["vault_id"] for member in rows]
            before = capture_access(conn, root_ids)
            for member in rows:
                merge = merges.get(member["id"])
                if merge is not None:
                    # Reconciliation can further reduce a dependent selection.
                    contribution = min(
                        merge.contribution, VaultRole(member["role"]), key=policy._ROLE_RANK.__getitem__,
                    )
                    if merge.active is None:
                        conn.execute(
                            """UPDATE vault_shares
                               SET user_id = ?, status = 'active', updated_at = ?, role = ?,
                                   grant_origin = ?, independent_role = ? WHERE id = ?""",
                            (user_id, now, contribution, "independent" if merge.independent_role else "companion",
                             merge.independent_role, member["id"]),
                        )
                    else:
                        self._apply_to_survivor(conn, merge, contribution, now)
                        self._merge_coverage(conn, member["id"], merge.active["id"])
                    if member["id"] == lead["id"]:
                        # A collision can leave a higher companion promotion on
                        # the survivor. Only the accepted offer is direct.
                        survivor = merge.active if merge.active is not None else member
                        conn.execute(
                            "UPDATE vault_shares SET direct_role = ? WHERE id = ?", (contribution, survivor["id"]),
                        )
                if merge is None or merge.active is not None:
                    conn.execute(
                        """UPDATE vault_shares SET user_id = ?, status = ?, updated_at = ?
                           WHERE id = ?""",
                        (user_id, "declined" if merge is None else "removed", now, member["id"]),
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
