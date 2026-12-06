"""Transactional account joining, administration, and invite policy."""

from __future__ import annotations

import secrets
import sqlite3
from datetime import timedelta
from typing import Literal, cast

from knowledge_api.audit import AuditLog
from knowledge_api.clock import Clock, format_utc
from knowledge_api.config import Settings
from knowledge_api.credentials import hash_credential, looks_like, new_credential
from knowledge_api.db import Database

from .email import normalize_email
from .models import (
    InviteSummary,
    LinkedIdentity,
    PendingRequest,
    Role,
    SignInOutcome,
    User,
    UserStatus,
    VerifiedIdentity,
)

AccountsErrorCode = Literal["forbidden", "not_found", "conflict"]


class AccountsError(RuntimeError):
    """A stable account-service error which HTTP and CLI callers can map."""

    def __init__(self, code: AccountsErrorCode):
        self.code = code
        super().__init__(code)


def revoke_user_sessions(
    conn: sqlite3.Connection,
    user_id: str,
    reason: str,
    now: str,
) -> int:
    """Revoke all live device and web sessions in the caller's transaction."""

    device = conn.execute(
        """UPDATE device_sessions
           SET revoked_at = ?, revoked_reason = ?
           WHERE user_id = ? AND revoked_at IS NULL""",
        (now, reason, user_id),
    ).rowcount
    web = conn.execute(
        """UPDATE web_sessions
           SET revoked_at = ?
           WHERE user_id = ? AND revoked_at IS NULL""",
        (now, user_id),
    ).rowcount
    return device + web


class AccountService:
    def __init__(
        self,
        db: Database,
        audit: AuditLog,
        clock: Clock,
        settings: Settings,
    ) -> None:
        self._db = db
        self._audit = audit
        self._clock = clock
        self._settings = settings

    def resolve_sign_in(
        self,
        conn: sqlite3.Connection,
        identity: VerifiedIdentity,
        *,
        invite_id: str | None,
        link_user_id: str | None,
        record_sign_in: bool = True,
    ) -> SignInOutcome:
        """Resolve an identity without committing the caller's transaction.

        Browser callers defer sign-in auditing until session issuance (web) or
        PKCE code exchange (Obsidian), after this identity-resolution step.
        """

        self._begin_write(conn)
        now = format_utc(self._clock.now())
        identity_row = conn.execute(
            """SELECT i.id AS identity_id, u.*
               FROM identities AS i
               JOIN users AS u ON u.id = i.user_id
               WHERE i.provider = ? AND i.subject = ?""",
            (identity.provider, identity.subject),
        ).fetchone()

        if identity_row is not None:
            user = self._row_to_user(identity_row)
            if link_user_id is not None and user.id != link_user_id:
                return SignInOutcome("link_conflict", None)
            outcome = self._outcome_for_user(user)
            if outcome is None:
                return SignInOutcome("link_conflict", None)
            conn.execute(
                "UPDATE identities SET last_used_at = ? WHERE id = ?",
                (now, identity_row["identity_id"]),
            )
            if record_sign_in:
                self._audit.record(
                    conn,
                    action="auth.sign_in",
                    actor_user_id=user.id,
                    target_type="user",
                    target_id=user.id,
                )
            return outcome

        normalized_email = (
            normalize_email(identity.email) if identity.email is not None else None
        )
        if (
            normalized_email is not None
            and identity.email_verified
            and identity.trusted_for_linking
        ):
            suspended_row = conn.execute(
                "SELECT * FROM users WHERE email = ? AND status = 'suspended'",
                (normalized_email,),
            ).fetchone()
            if suspended_row is not None:
                return SignInOutcome(
                    "suspended",
                    self._row_to_user(suspended_row),
                )

        if link_user_id is not None:
            target_row = conn.execute(
                "SELECT * FROM users WHERE id = ?",
                (link_user_id,),
            ).fetchone()
            if target_row is None:
                return SignInOutcome("link_conflict", None)
            target = self._row_to_user(target_row)
            outcome = self._outcome_for_user(target)
            if outcome is None:
                return SignInOutcome("link_conflict", None)
            self._insert_identity(conn, target.id, identity, now)
            self._audit.record(
                conn,
                action="identity.linked",
                actor_user_id=target.id,
                target_type="user",
                target_id=target.id,
                details={"provider": identity.provider},
            )
            return outcome

        if (
            normalized_email is not None
            and identity.email_verified
            and identity.trusted_for_linking
        ):
            target_row = conn.execute(
                """SELECT * FROM users
                   WHERE email = ? AND status IN ('active', 'pending')""",
                (normalized_email,),
            ).fetchone()
            if target_row is not None:
                target = self._row_to_user(target_row)
                self._insert_identity(conn, target.id, identity, now)
                self._audit.record(
                    conn,
                    action="identity.linked",
                    actor_user_id=target.id,
                    target_type="user",
                    target_id=target.id,
                    details={"provider": identity.provider},
                )
                outcome = self._outcome_for_user(target)
                assert outcome is not None
                return outcome

        invite_is_valid = False
        if invite_id is not None:
            invite_is_valid = (
                conn.execute(
                    """SELECT 1 FROM invites
                       WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL
                         AND julianday(expires_at) > julianday(?)""",
                    (invite_id, now),
                ).fetchone()
                is not None
            )

        if not invite_is_valid and self._settings.join_mode == "invite":
            return SignInOutcome("invite_required", None)
        if not invite_is_valid and self._settings.join_mode == "approval":
            pending_count = conn.execute(
                "SELECT count(*) FROM users WHERE status = 'pending'"
            ).fetchone()[0]
            if pending_count >= 50:
                return SignInOutcome("pending", None)

        status = (
            UserStatus.ACTIVE
            if invite_is_valid or self._settings.join_mode == "open"
            else UserStatus.PENDING
        )
        user = self._create_user(conn, identity, normalized_email, status, now)

        if invite_is_valid:
            consumed = conn.execute(
                """UPDATE invites
                   SET used_by = ?, used_at = ?
                   WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL
                     AND julianday(expires_at) > julianday(?)""",
                (user.id, now, invite_id, now),
            ).rowcount
            if consumed != 1:
                raise RuntimeError("valid invite could not be consumed")
            self._audit.record(
                conn,
                action="invite.used",
                actor_user_id=user.id,
                target_type="invite",
                target_id=invite_id,
            )
            return SignInOutcome("active", user)

        if status is UserStatus.PENDING:
            conn.execute(
                """INSERT INTO enrolment_requests
                   (id, user_id, status, created_at)
                   VALUES (?, ?, 'pending', ?)""",
                (secrets.token_hex(16), user.id, now),
            )
            self._audit.record(
                conn,
                action="enrolment.requested",
                actor_user_id=user.id,
                target_type="user",
                target_id=user.id,
            )
            return SignInOutcome("pending", user)

        if record_sign_in:
            self._audit.record(
                conn,
                action="auth.sign_in",
                actor_user_id=user.id,
                target_type="user",
                target_id=user.id,
            )
        return SignInOutcome("active", user)

    def create_owner(self, email: str, display_name: str) -> User:
        normalized_email = normalize_email(email)
        if normalized_email is None:
            raise ValueError("invalid email address")
        name = display_name.strip()[:64] or normalized_email.split("@", 1)[0]
        now = format_utc(self._clock.now())
        with self._db.connect() as conn:
            self._begin_write(conn)
            if conn.execute("SELECT 1 FROM users WHERE role = 'owner'").fetchone():
                raise AccountsError("conflict")
            user_id = secrets.token_hex(16)
            conn.execute(
                """INSERT INTO users
                   (id, email, display_name, role, status, plan, quota_bytes,
                    used_bytes, created_at, updated_at)
                   VALUES (?, ?, ?, 'owner', 'active', 'default', ?, 0, ?, ?)""",
                (
                    user_id,
                    normalized_email,
                    name,
                    self._settings.default_quota_bytes,
                    now,
                    now,
                ),
            )
            self._audit.record(
                conn,
                action="owner.created",
                actor_user_id=user_id,
                target_type="user",
                target_id=user_id,
                details={"method": "cli"},
            )
            row = conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
            assert row is not None
            return self._row_to_user(row)

    def get_user(self, user_id: str) -> User | None:
        with self._db.connect() as conn:
            row = conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
        return None if row is None else self._row_to_user(row)

    def list_users(self) -> list[User]:
        with self._db.connect() as conn:
            rows = conn.execute(
                "SELECT * FROM users ORDER BY display_name COLLATE NOCASE, id"
            ).fetchall()
        return [self._row_to_user(row) for row in rows]

    def list_pending(self) -> list[User]:
        with self._db.connect() as conn:
            rows = conn.execute(
                """SELECT * FROM users WHERE status = 'pending'
                   ORDER BY display_name COLLATE NOCASE, id"""
            ).fetchall()
        return [self._row_to_user(row) for row in rows]

    def list_pending_requests(self) -> list[PendingRequest]:
        with self._db.connect() as conn:
            rows = conn.execute(
                """SELECT u.*, r.created_at AS requested_at,
                          coalesce(
                              u.email,
                              (SELECT i.email FROM identities AS i
                               WHERE i.user_id = u.id
                               ORDER BY i.created_at, i.id LIMIT 1)
                          ) AS requested_email,
                          coalesce(
                              (SELECT i.provider FROM identities AS i
                               WHERE i.user_id = u.id
                               ORDER BY i.created_at, i.id LIMIT 1),
                              'unknown'
                          ) AS provider
                   FROM enrolment_requests AS r
                   JOIN users AS u ON u.id = r.user_id
                   WHERE r.status = 'pending' AND u.status = 'pending'
                   ORDER BY julianday(r.created_at), r.id"""
            ).fetchall()
        return [
            PendingRequest(
                user=self._row_to_user(row),
                email=row["requested_email"],
                provider=row["provider"],
                requested_at=row["requested_at"],
            )
            for row in rows
        ]

    def list_identities(self, user_id: str) -> list[LinkedIdentity]:
        with self._db.connect() as conn:
            rows = conn.execute(
                """SELECT provider, email, created_at, last_used_at
                   FROM identities WHERE user_id = ?
                   ORDER BY provider COLLATE NOCASE, id""",
                (user_id,),
            ).fetchall()
        return [LinkedIdentity(**dict(row)) for row in rows]

    def list_invites(self) -> list[InviteSummary]:
        with self._db.connect() as conn:
            rows = conn.execute(
                """SELECT id, created_at, expires_at, used_at, revoked_at
                   FROM invites ORDER BY julianday(created_at) DESC, id DESC"""
            ).fetchall()
        return [InviteSummary(**dict(row)) for row in rows]

    def approve(self, actor: User, user_id: str) -> None:
        now = format_utc(self._clock.now())
        with self._db.connect() as conn:
            self._begin_write(conn)
            current_actor = self._active_actor(conn, actor.id)
            target = self._target(conn, user_id)
            self._authorize_target(current_actor, target)
            request = conn.execute(
                "SELECT status FROM enrolment_requests WHERE user_id = ?",
                (user_id,),
            ).fetchone()
            if (
                target.status is not UserStatus.PENDING
                or request is None
                or request["status"] != "pending"
            ):
                raise AccountsError("conflict")
            conn.execute(
                """UPDATE enrolment_requests
                   SET status = 'approved', decided_by = ?, decided_at = ?
                   WHERE user_id = ?""",
                (current_actor.id, now, user_id),
            )
            conn.execute(
                "UPDATE users SET status = 'active', updated_at = ? WHERE id = ?",
                (now, user_id),
            )
            self._audit.record(
                conn,
                action="enrolment.approved",
                actor_user_id=current_actor.id,
                target_type="user",
                target_id=user_id,
            )

    def reject(self, actor: User, user_id: str) -> None:
        now = format_utc(self._clock.now())
        with self._db.connect() as conn:
            self._begin_write(conn)
            current_actor = self._active_actor(conn, actor.id)
            target = self._target(conn, user_id)
            self._authorize_target(current_actor, target)
            request = conn.execute(
                "SELECT status FROM enrolment_requests WHERE user_id = ?",
                (user_id,),
            ).fetchone()
            if (
                target.status is not UserStatus.PENDING
                or request is None
                or request["status"] != "pending"
            ):
                raise AccountsError("conflict")
            conn.execute(
                """UPDATE enrolment_requests
                   SET status = 'rejected', decided_by = ?, decided_at = ?
                   WHERE user_id = ?""",
                (current_actor.id, now, user_id),
            )
            self._tombstone(conn, user_id, now)
            self._audit.record(
                conn,
                action="enrolment.rejected",
                actor_user_id=current_actor.id,
                target_type="user",
                target_id=user_id,
            )

    def suspend(self, actor: User, user_id: str) -> None:
        now = format_utc(self._clock.now())
        with self._db.connect() as conn:
            self._begin_write(conn)
            current_actor = self._active_actor(conn, actor.id)
            target = self._target(conn, user_id)
            self._authorize_target(current_actor, target)
            if target.status is not UserStatus.ACTIVE:
                raise AccountsError("conflict")
            conn.execute(
                "UPDATE users SET status = 'suspended', updated_at = ? WHERE id = ?",
                (now, user_id),
            )
            revoke_user_sessions(conn, user_id, "user_suspended", now)
            self._audit.record(
                conn,
                action="user.suspended",
                actor_user_id=current_actor.id,
                target_type="user",
                target_id=user_id,
            )

    def reactivate(self, actor: User, user_id: str) -> None:
        now = format_utc(self._clock.now())
        with self._db.connect() as conn:
            self._begin_write(conn)
            current_actor = self._active_actor(conn, actor.id)
            target = self._target(conn, user_id)
            self._authorize_target(current_actor, target)
            if target.status is not UserStatus.SUSPENDED:
                raise AccountsError("conflict")
            conn.execute(
                "UPDATE users SET status = 'active', updated_at = ? WHERE id = ?",
                (now, user_id),
            )
            self._audit.record(
                conn,
                action="user.reactivated",
                actor_user_id=current_actor.id,
                target_type="user",
                target_id=user_id,
            )

    def delete(self, actor: User, user_id: str) -> None:
        now = format_utc(self._clock.now())
        with self._db.connect() as conn:
            self._begin_write(conn)
            current_actor = self._active_actor(conn, actor.id)
            target = self._target(conn, user_id)
            self._authorize_target(current_actor, target)
            if target.status is UserStatus.DELETED:
                raise AccountsError("conflict")
            conn.execute(
                """UPDATE enrolment_requests
                   SET status = 'rejected', decided_by = ?, decided_at = ?
                   WHERE user_id = ? AND status = 'pending'""",
                (current_actor.id, now, user_id),
            )
            self._tombstone(conn, user_id, now)
            self._audit.record(
                conn,
                action="user.deleted",
                actor_user_id=current_actor.id,
                target_type="user",
                target_id=user_id,
            )

    def sign_out_everywhere(self, actor: User, user_id: str) -> int:
        """Revoke a managed user's sessions after transactional authorization."""

        now = format_utc(self._clock.now())
        with self._db.connect() as conn:
            self._begin_write(conn)
            current_actor = self._active_actor(conn, actor.id)
            target = self._target(conn, user_id)
            self._authorize_target(current_actor, target)
            if target.status is UserStatus.DELETED:
                raise AccountsError("conflict")
            count = revoke_user_sessions(
                conn,
                user_id,
                "signed_out_by_admin",
                now,
            )
            self._audit.record(
                conn,
                action="device.revoked",
                actor_user_id=current_actor.id,
                target_type="user",
                target_id=user_id,
                details={"reason": "signed_out_by_admin", "count": count},
            )
        return count

    def set_role(self, actor: User, user_id: str, role: Role) -> None:
        try:
            requested_role = Role(role)
        except ValueError as exc:
            raise ValueError("role must be admin or member") from exc
        if requested_role not in (Role.ADMIN, Role.MEMBER):
            raise ValueError("role must be admin or member")
        now = format_utc(self._clock.now())
        with self._db.connect() as conn:
            self._begin_write(conn)
            current_actor = self._active_actor(conn, actor.id)
            if current_actor.role is not Role.OWNER:
                raise AccountsError("forbidden")
            target = self._target(conn, user_id)
            if target.role is Role.OWNER:
                raise AccountsError("forbidden")
            if target.status is UserStatus.DELETED:
                raise AccountsError("conflict")
            conn.execute(
                "UPDATE users SET role = ?, updated_at = ? WHERE id = ?",
                (requested_role, now, user_id),
            )
            self._audit.record(
                conn,
                action="user.role_changed",
                actor_user_id=current_actor.id,
                target_type="user",
                target_id=user_id,
                details={"role": requested_role.value},
            )

    def set_quota(self, actor: User, user_id: str, quota_bytes: int) -> None:
        if isinstance(quota_bytes, bool) or not isinstance(quota_bytes, int) or quota_bytes < 0:
            raise ValueError("quota_bytes must be a non-negative integer")
        now = format_utc(self._clock.now())
        with self._db.connect() as conn:
            self._begin_write(conn)
            current_actor = self._active_actor(conn, actor.id)
            target = self._target(conn, user_id)
            self._authorize_target(
                current_actor,
                target,
                allow_owner_self_quota=True,
            )
            conn.execute(
                "UPDATE users SET quota_bytes = ?, updated_at = ? WHERE id = ?",
                (quota_bytes, now, user_id),
            )
            self._audit.record(
                conn,
                action="user.quota_changed",
                actor_user_id=current_actor.id,
                target_type="user",
                target_id=user_id,
                details={"quota_bytes": quota_bytes},
            )

    def create_invite(self, actor: User, ttl_days: int = 7) -> tuple[str, str]:
        if isinstance(ttl_days, bool) or not isinstance(ttl_days, int) or ttl_days <= 0:
            raise ValueError("ttl_days must be a positive integer")
        now_value = self._clock.now()
        now = format_utc(now_value)
        expires_at = format_utc(now_value + timedelta(days=ttl_days))
        credential = new_credential("kin")
        with self._db.connect() as conn:
            self._begin_write(conn)
            current_actor = self._active_actor(conn, actor.id)
            if current_actor.role not in (Role.OWNER, Role.ADMIN):
                raise AccountsError("forbidden")
            conn.execute(
                """INSERT INTO invites
                   (id, code_hash, created_by, created_at, expires_at)
                   VALUES (?, ?, ?, ?, ?)""",
                (
                    credential.id,
                    credential.hash,
                    current_actor.id,
                    now,
                    expires_at,
                ),
            )
            self._audit.record(
                conn,
                action="invite.created",
                actor_user_id=current_actor.id,
                target_type="invite",
                target_id=credential.id,
                details={"ttl_days": ttl_days},
            )
        return credential.id, credential.plaintext

    def revoke_invite(self, actor: User, invite_id: str) -> None:
        now = format_utc(self._clock.now())
        with self._db.connect() as conn:
            self._begin_write(conn)
            current_actor = self._active_actor(conn, actor.id)
            if current_actor.role not in (Role.OWNER, Role.ADMIN):
                raise AccountsError("forbidden")
            invite = conn.execute(
                "SELECT used_at, revoked_at FROM invites WHERE id = ?",
                (invite_id,),
            ).fetchone()
            if invite is None:
                raise AccountsError("not_found")
            if invite["used_at"] is not None or invite["revoked_at"] is not None:
                raise AccountsError("conflict")
            conn.execute(
                "UPDATE invites SET revoked_at = ? WHERE id = ?",
                (now, invite_id),
            )
            self._audit.record(
                conn,
                action="invite.revoked",
                actor_user_id=current_actor.id,
                target_type="invite",
                target_id=invite_id,
            )

    def find_invite(self, code: str) -> str | None:
        if not looks_like("kin", code):
            return None
        now = format_utc(self._clock.now())
        code_hash = hash_credential(code)
        with self._db.connect() as conn:
            row = conn.execute(
                """SELECT id FROM invites
                   WHERE code_hash = ? AND used_at IS NULL AND revoked_at IS NULL
                     AND julianday(expires_at) > julianday(?)""",
                (code_hash, now),
            ).fetchone()
        return None if row is None else cast(str, row["id"])

    @staticmethod
    def _begin_write(conn: sqlite3.Connection) -> None:
        if not conn.in_transaction:
            conn.execute("BEGIN IMMEDIATE")

    @staticmethod
    def _row_to_user(row: sqlite3.Row) -> User:
        return User(
            id=row["id"],
            email=row["email"],
            display_name=row["display_name"],
            role=Role(row["role"]),
            status=UserStatus(row["status"]),
            plan=row["plan"],
            quota_bytes=row["quota_bytes"],
            used_bytes=row["used_bytes"],
        )

    @staticmethod
    def _outcome_for_user(user: User) -> SignInOutcome | None:
        if user.status is UserStatus.ACTIVE:
            return SignInOutcome("active", user)
        if user.status is UserStatus.PENDING:
            return SignInOutcome("pending", user)
        if user.status is UserStatus.SUSPENDED:
            return SignInOutcome("suspended", user)
        return None

    def _create_user(
        self,
        conn: sqlite3.Connection,
        identity: VerifiedIdentity,
        normalized_email: str | None,
        status: UserStatus,
        now: str,
    ) -> User:
        user_email = None
        if (
            identity.email_verified
            and identity.trusted_for_linking
            and normalized_email is not None
        ):
            holder = conn.execute(
                "SELECT 1 FROM users WHERE email = ?",
                (normalized_email,),
            ).fetchone()
            if holder is None:
                user_email = normalized_email
        display_name = self._new_display_name(identity, normalized_email)
        user_id = secrets.token_hex(16)
        conn.execute(
            """INSERT INTO users
               (id, email, display_name, role, status, plan, quota_bytes,
                used_bytes, created_at, updated_at)
               VALUES (?, ?, ?, 'member', ?, 'default', ?, 0, ?, ?)""",
            (
                user_id,
                user_email,
                display_name,
                status,
                self._settings.default_quota_bytes,
                now,
                now,
            ),
        )
        self._insert_identity(conn, user_id, identity, now)
        row = conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
        assert row is not None
        return self._row_to_user(row)

    @staticmethod
    def _new_display_name(
        identity: VerifiedIdentity,
        normalized_email: str | None,
    ) -> str:
        asserted_name = (identity.display_name or "").strip()
        if asserted_name:
            return asserted_name[:64]
        if normalized_email is not None:
            return normalized_email.split("@", 1)[0]
        return "New user"

    @staticmethod
    def _insert_identity(
        conn: sqlite3.Connection,
        user_id: str,
        identity: VerifiedIdentity,
        now: str,
    ) -> None:
        conn.execute(
            """INSERT INTO identities
               (id, user_id, provider, subject, email, email_verified,
                created_at, last_used_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
            (
                secrets.token_hex(16),
                user_id,
                identity.provider,
                identity.subject,
                identity.email,
                identity.email_verified,
                now,
                now,
            ),
        )

    def _active_actor(self, conn: sqlite3.Connection, actor_id: str) -> User:
        row = conn.execute("SELECT * FROM users WHERE id = ?", (actor_id,)).fetchone()
        if row is None:
            raise AccountsError("forbidden")
        actor = self._row_to_user(row)
        if actor.status is not UserStatus.ACTIVE:
            raise AccountsError("forbidden")
        return actor

    def _target(self, conn: sqlite3.Connection, user_id: str) -> User:
        row = conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
        if row is None:
            raise AccountsError("not_found")
        return self._row_to_user(row)

    @staticmethod
    def _authorize_target(
        actor: User,
        target: User,
        *,
        allow_owner_self_quota: bool = False,
    ) -> None:
        if target.role is Role.OWNER:
            if (
                allow_owner_self_quota
                and actor.role is Role.OWNER
                and actor.id == target.id
            ):
                return
            raise AccountsError("forbidden")
        if actor.role is Role.OWNER:
            return
        if actor.role is Role.ADMIN and target.role is not Role.ADMIN:
            return
        raise AccountsError("forbidden")

    @staticmethod
    def _tombstone(conn: sqlite3.Connection, user_id: str, now: str) -> None:
        revoke_user_sessions(conn, user_id, "user_deleted", now)
        conn.execute("DELETE FROM identities WHERE user_id = ?", (user_id,))
        conn.execute(
            """DELETE FROM vault_shares WHERE user_id = ?
               OR (user_id IS NULL AND email = (SELECT email FROM users WHERE id = ?))""",
            (user_id, user_id),
        )
        conn.execute(
            """UPDATE users
               SET status = 'deleted', email = NULL,
                   display_name = 'Deleted user', updated_at = ?
               WHERE id = ?""",
            (now, user_id),
        )
