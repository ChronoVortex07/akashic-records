"""PKCE sign-in, device credentials, and browser sessions."""

from __future__ import annotations

import base64
import hashlib
import hmac
import re
import secrets
import sqlite3
import threading
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from typing import Literal, Protocol

from knowledge_api.audit import AuditLog
from knowledge_api.clock import Clock, format_utc
from knowledge_api.credentials import (
    Credential,
    hash_credential,
    looks_like,
    new_credential,
    new_user_code,
    normalize_user_code,
)
from knowledge_api.db import Database

from .models import Role, User, UserStatus
from .service import revoke_user_sessions

_CHALLENGE = re.compile(r"[A-Za-z0-9_-]{43,128}")
_STATE = re.compile(r"[A-Za-z0-9_-]{16,128}")
_VERIFIER = re.compile(r"[A-Za-z0-9._~-]{43,128}")
_PLATFORMS = frozenset({"windows", "macos", "linux", "android", "ios"})
_ACCESS_SECONDS = 900
_SESSION_DAYS = 90
_GRACE_SECONDS = 30

SessionErrorCode = Literal["invalid_grant", "session_revoked"]


class _Timer(Protocol):
    daemon: bool

    def start(self) -> None: ...

    def cancel(self) -> None: ...


_TimerFactory = Callable[[float, Callable[[], None]], _Timer]


class SessionError(RuntimeError):
    """A stable error for authentication callers, without credential material."""

    def __init__(self, code: SessionErrorCode):
        self.code = code
        super().__init__(code)


@dataclass(frozen=True)
class Flow:
    id_hash: str
    client: Literal["obsidian", "web"]
    purpose: Literal["sign_in", "link"]
    link_user_id: str | None
    code_challenge: str | None
    client_state: str | None
    device_name: str | None
    platform: str | None
    invite_id: str | None
    email: str | None
    expires_at: str
    oidc_provider: str | None = None
    oidc_state: str | None = field(default=None, repr=False)
    oidc_nonce: str | None = field(default=None, repr=False)
    oidc_verifier: str | None = field(default=None, repr=False)


@dataclass(frozen=True)
class DeviceSession:
    id: str
    user_id: str
    name: str | None
    platform: str | None
    created_at: str
    last_seen_at: str
    expires_at: str
    revoked_at: str | None


@dataclass(frozen=True)
class AccessTokenAuthentication:
    session: DeviceSession
    expires_at: datetime


@dataclass(frozen=True)
class WebSession:
    hash: str
    user_id: str
    csrf_secret: str = field(repr=False)
    expires_at: str


@dataclass(frozen=True)
class TokenPair:
    access_token: str = field(repr=False)
    refresh_token: str = field(repr=False)
    device_session_id: str
    user: User
    expires_in: int = _ACCESS_SECONDS


def _device_name(value: str) -> str:
    if not isinstance(value, str):
        raise ValueError("device name must be 1-64 printable characters")
    trimmed = value.strip()
    if not 1 <= len(trimmed) <= 64 or not trimmed.isprintable():
        raise ValueError("device name must be 1-64 printable characters")
    return trimmed


class SessionService:
    def __init__(
        self, db: Database, audit: AuditLog, clock: Clock, *,
        timer_factory: _TimerFactory = threading.Timer,
    ) -> None:
        self._db = db
        self._audit = audit
        self._clock = clock
        # Hold this lock through commit and publication of a rotated pair. A local
        # retry must not observe the committed used token before its cache entry.
        self._refresh_lock = threading.Lock()
        self._refresh_grace: dict[str, tuple[TokenPair, datetime]] = {}
        self._timer_factory = timer_factory
        self._grace_timer: _Timer | None = None
        self._grace_timer_deadline: datetime | None = None
        self._grace_timer_generation = 0
        self._flow_cleanup_lock = threading.Lock()
        self._last_flow_cleanup_at: datetime | None = None

    def cleanup_expired_flows(self) -> int:
        """Delete one old-flow batch, no more than once every five minutes."""

        with self._flow_cleanup_lock:
            now = self._clock.now()
            if (
                self._last_flow_cleanup_at is not None
                and now < self._last_flow_cleanup_at + timedelta(seconds=300)
            ):
                return 0
            cutoff = format_utc(now - timedelta(seconds=3600))
            with self._db.connect() as conn:
                conn.execute(
                    """DELETE FROM auth_flows
                       WHERE id_hash IN (
                           SELECT id_hash FROM auth_flows
                           WHERE julianday(expires_at) < julianday(?)
                             AND (
                                 auth_code_expires_at IS NULL
                                 OR julianday(auth_code_expires_at) < julianday(?)
                             )
                           ORDER BY julianday(expires_at), id_hash
                           LIMIT 500
                       )""",
                    (cutoff, cutoff),
                )
                deleted = conn.execute("SELECT changes()").fetchone()[0]
            self._last_flow_cleanup_at = now
            return int(deleted)

    def start_flow(
        self,
        *,
        client: Literal["obsidian", "web"],
        purpose: Literal["sign_in", "link"],
        code_challenge: str | None,
        client_state: str | None,
        device_name: str | None,
        platform: str | None,
        link_user_id: str | None,
        invite_id: str | None,
    ) -> str:
        with self._refresh_lock:
            self._evict_expired_grace()
        if client not in ("obsidian", "web") or purpose not in ("sign_in", "link"):
            raise ValueError("invalid flow client or purpose")
        if purpose == "link" and not link_user_id:
            raise ValueError("link flow requires a user")
        if client == "obsidian":
            if not isinstance(code_challenge, str) or _CHALLENGE.fullmatch(code_challenge) is None:
                raise ValueError("invalid S256 challenge")
            if not isinstance(client_state, str) or _STATE.fullmatch(client_state) is None:
                raise ValueError("invalid client state")
        elif code_challenge is not None or client_state is not None:
            raise ValueError("web flow cannot have PKCE or client state")
        name = None if device_name is None else _device_name(device_name)
        if platform is not None and (not isinstance(platform, str) or platform not in _PLATFORMS):
            raise ValueError("invalid platform")
        cookie = new_credential("kfl")
        now = self._clock.now()
        with self._db.connect() as conn:
            conn.execute(
                """INSERT INTO auth_flows
                   (id_hash, client, purpose, link_user_id, code_challenge, client_state,
                    device_name, platform, invite_id, created_at, expires_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (
                    cookie.hash, client, purpose, link_user_id, code_challenge, client_state,
                    name, platform, invite_id, format_utc(now),
                    format_utc(now + timedelta(seconds=900)),
                ),
            )
        return cookie.plaintext

    def get_flow(self, cookie_value: str) -> Flow | None:
        with self._refresh_lock:
            self._evict_expired_grace()
        if not looks_like("kfl", cookie_value):
            return None
        with self._db.connect() as conn:
            row = conn.execute(
                """SELECT id_hash, client, purpose, link_user_id, code_challenge,
                          client_state, device_name, platform, invite_id, email, expires_at,
                          oidc_provider, oidc_state, oidc_nonce, oidc_verifier
                   FROM auth_flows WHERE id_hash = ? AND completed_at IS NULL
                     AND julianday(expires_at) > julianday(?)""",
                (hash_credential(cookie_value), format_utc(self._clock.now())),
            ).fetchone()
        return None if row is None else Flow(**dict(row))

    def set_flow_oidc(
        self, flow: Flow, *, provider: str, state: str, nonce: str, verifier: str,
    ) -> None:
        """Bind an OIDC authorization attempt to this live browser flow."""
        with self._db.connect() as conn:
            changed = conn.execute(
                """UPDATE auth_flows SET oidc_provider = ?, oidc_state = ?,
                          oidc_nonce = ?, oidc_verifier = ?
                   WHERE id_hash = ? AND completed_at IS NULL
                     AND julianday(expires_at) > julianday(?)""",
                (provider, state, nonce, verifier, flow.id_hash, format_utc(self._clock.now())),
            ).rowcount
        if changed != 1:
            raise SessionError("invalid_grant")

    def consume_flow_oidc(self, flow: Flow) -> bool:
        """Claim the previously matched OIDC attempt once, before exchanging it."""
        with self._db.connect() as conn:
            return conn.execute(
                """UPDATE auth_flows SET oidc_state = NULL, oidc_nonce = NULL,
                          oidc_verifier = NULL, oidc_provider = NULL
                   WHERE id_hash = ? AND oidc_state = ? AND completed_at IS NULL
                     AND julianday(expires_at) > julianday(?)""",
                (flow.id_hash, flow.oidc_state, format_utc(self._clock.now())),
            ).rowcount == 1

    def get_completed_obsidian_flow(self, cookie_value: str, code: str) -> Flow | None:
        """Read display metadata only when both browser cookies match a live code."""
        if not looks_like("kfl", cookie_value):
            return None
        with self._db.connect() as conn:
            row = conn.execute(
                """SELECT id_hash, client, purpose, link_user_id, code_challenge,
                          client_state, device_name, platform, invite_id, email, expires_at,
                          auth_code_hash
                   FROM auth_flows WHERE id_hash = ? AND client = 'obsidian'
                     AND completed_at IS NOT NULL AND auth_code_hash IS NOT NULL
                     AND julianday(auth_code_expires_at) > julianday(?)""",
                (hash_credential(cookie_value), format_utc(self._clock.now())),
            ).fetchone()
        if row is None or not hmac.compare_digest(row["auth_code_hash"], hash_credential(code)):
            return None
        values = dict(row)
        del values["auth_code_hash"]
        return Flow(**values)

    def complete_flow(self, flow: Flow, user: User) -> str | None:
        with self._refresh_lock:
            self._evict_expired_grace()
        with self._db.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            now = self._clock.now()
            row = conn.execute(
                """SELECT client FROM auth_flows WHERE id_hash = ?
                   AND completed_at IS NULL AND julianday(expires_at) > julianday(?)""",
                (flow.id_hash, format_utc(now)),
            ).fetchone()
            if row is None:
                raise SessionError("invalid_grant")
            code = new_user_code() if row["client"] == "obsidian" else None
            completed = conn.execute(
                """UPDATE auth_flows SET outcome_user_id = ?, completed_at = ?,
                          auth_code_hash = ?, auth_code_expires_at = ?
                   WHERE id_hash = ? AND completed_at IS NULL""",
                (
                    user.id, format_utc(now),
                    None if code is None else hash_credential(code),
                    None if code is None else format_utc(now + timedelta(seconds=300)),
                    flow.id_hash,
                ),
            ).rowcount
            if completed != 1:
                raise SessionError("invalid_grant")
        return code

    def exchange_code(
        self, *, code: str, code_verifier: str, device_name: str, platform: str,
    ) -> TokenPair:
        with self._refresh_lock:
            self._evict_expired_grace()
        normalized = normalize_user_code(code)
        if normalized is None:
            raise SessionError("invalid_grant")
        with self._db.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            # Do not filter by expiry, verifier, or user status here: every
            # presentation consumes the code, including unsuccessful exchanges.
            consumed = conn.execute(
                """UPDATE auth_flows SET auth_code_hash = NULL
                   WHERE auth_code_hash = ? RETURNING *""",
                (hash_credential(normalized),),
            )
            rows = consumed.fetchall()
            count = consumed.rowcount
        if count != 1:
            raise SessionError("invalid_grant")

        # Commit consumption separately so even a later failed session/audit
        # write cannot restore this single-use code. Issuance itself is atomic.
        try:
            with self._db.connect() as conn:
                conn.execute("BEGIN IMMEDIATE")
                now = self._clock.now()
                flow = rows[0]
                name = _device_name(device_name)
                user = self._get_user(conn, flow["outcome_user_id"])
                if not (
                    flow["client"] == "obsidian"
                    and flow["completed_at"] is not None
                    and flow["auth_code_expires_at"] is not None
                    and datetime.fromisoformat(flow["auth_code_expires_at"]) > now
                    and isinstance(code_verifier, str)
                    and _VERIFIER.fullmatch(code_verifier) is not None
                    and flow["code_challenge"] is not None
                    and hmac.compare_digest(
                        base64.urlsafe_b64encode(
                            hashlib.sha256(code_verifier.encode("ascii")).digest()
                        ).decode("ascii").rstrip("="),
                        flow["code_challenge"],
                    )
                    and isinstance(platform, str)
                    and platform in _PLATFORMS
                    and user is not None
                    and user.status is UserStatus.ACTIVE
                ):
                    raise SessionError("invalid_grant")
                session_id = secrets.token_hex(16)
                conn.execute(
                    """INSERT INTO device_sessions
                       (id, user_id, name, platform, created_at, last_seen_at, expires_at)
                       VALUES (?, ?, ?, ?, ?, ?, ?)""",
                    (
                        session_id, user.id, name, platform, format_utc(now),
                        format_utc(now), format_utc(now + timedelta(days=_SESSION_DAYS)),
                    ),
                )
                pair = self._store_pair(
                    conn, session_id, user, now, new_credential("kat"), new_credential("krt"),
                )
                self._audit.record(
                    conn, action="auth.sign_in", actor_user_id=user.id,
                    device_session_id=session_id, target_type="device_session",
                    target_id=session_id, details={"client": "obsidian", "platform": platform},
                )
        except Exception:
            # After consumption every failure is a burned, invalid grant.
            raise SessionError("invalid_grant") from None
        return pair

    def refresh(self, refresh_token: str) -> TokenPair:
        with self._refresh_lock:
            self._evict_expired_grace()
            if not looks_like("krt", refresh_token):
                raise SessionError("invalid_grant")
            old_hash = hash_credential(refresh_token)
            with self._db.connect() as conn:
                conn.execute("BEGIN IMMEDIATE")
                now = self._clock.now()
                token = conn.execute(
                    "SELECT * FROM refresh_tokens WHERE hash = ?", (old_hash,),
                ).fetchone()
                if token is None:
                    raise SessionError("invalid_grant")
                session = conn.execute(
                    "SELECT * FROM device_sessions WHERE id = ?", (token["device_session_id"],),
                ).fetchone()
                user = self._get_user(conn, session["user_id"])
                if (
                    session["revoked_at"] is not None
                    or datetime.fromisoformat(session["expires_at"]) <= now
                    or user is None or user.status is not UserStatus.ACTIVE
                ):
                    raise SessionError("session_revoked")
                access = new_credential("kat")
                replacement = new_credential("krt")
                rotated = conn.execute(
                    """UPDATE refresh_tokens
                       SET used_at = ?, replaced_by_hash = ?, replacement_access_hash = ?
                       WHERE hash = ? AND used_at IS NULL""",
                    (format_utc(now), replacement.hash, access.hash, old_hash),
                ).rowcount
                if rotated == 1:
                    conn.execute(
                        "DELETE FROM access_tokens WHERE device_session_id = ?", (session["id"],),
                    )
                    pair = self._store_pair(conn, session["id"], user, now, access, replacement)
                    conn.execute(
                        "UPDATE device_sessions SET expires_at = ? WHERE id = ?",
                        (format_utc(now + timedelta(days=_SESSION_DAYS)), session["id"]),
                    )
                    self._touch_session(conn, session, now)
                else:
                    pair = self._retry_pair(conn, old_hash, token)
                    if pair is None:
                        conn.execute(
                            """UPDATE device_sessions SET revoked_at = ?, revoked_reason = 'refresh_reuse'
                               WHERE id = ? AND revoked_at IS NULL""",
                            (format_utc(now), session["id"]),
                        )
                        self._audit.record(
                            conn, action="auth.refresh_reuse", actor_user_id=user.id,
                            device_session_id=session["id"], target_type="device_session",
                            target_id=session["id"],
                        )
            # Commit before caching/returning a pair or raising a reuse error.
            if pair is None:
                self._refresh_grace = {
                    key: entry for key, entry in self._refresh_grace.items()
                    if entry[0].device_session_id != session["id"]
                }
                self._schedule_grace_timer()
                raise SessionError("session_revoked")
            if rotated == 1:
                self._refresh_grace[old_hash] = (pair, now + timedelta(seconds=_GRACE_SECONDS))
                self._schedule_grace_timer()
            return pair

    def _evict_expired_grace(self) -> None:
        """Drop expired plaintext pairs while the caller holds the refresh lock."""
        now = self._clock.now()
        self._refresh_grace = {
            key: entry for key, entry in self._refresh_grace.items() if entry[1] > now
        }
        self._schedule_grace_timer()

    def _schedule_grace_timer(self) -> None:
        """Keep one daemon timer aimed at the earliest cached grace expiry."""
        if not self._refresh_grace:
            if self._grace_timer is not None:
                self._grace_timer.cancel()
                self._grace_timer = None
                self._grace_timer_deadline = None
                self._grace_timer_generation += 1
            return

        deadline = min(entry[1] for entry in self._refresh_grace.values())
        if self._grace_timer is not None and self._grace_timer_deadline == deadline:
            return
        if self._grace_timer is not None:
            self._grace_timer.cancel()

        self._grace_timer_generation += 1
        generation = self._grace_timer_generation
        delay = max(0.0, (deadline - self._clock.now()).total_seconds())
        timer = self._timer_factory(delay, lambda: self._grace_timer_fired(generation))
        timer.daemon = True
        self._grace_timer = timer
        self._grace_timer_deadline = deadline
        timer.start()

    def _grace_timer_fired(self, generation: int) -> None:
        with self._refresh_lock:
            if generation != self._grace_timer_generation:
                return
            self._grace_timer = None
            self._grace_timer_deadline = None
            self._evict_expired_grace()

    def _retry_pair(self, conn: sqlite3.Connection, old_hash: str, token: sqlite3.Row) -> TokenPair | None:
        cached = self._refresh_grace.get(old_hash)
        if cached is None:
            return None
        pair, deadline = cached
        if deadline <= self._clock.now():
            return None
        if (
            hash_credential(pair.refresh_token) != token["replaced_by_hash"]
            or hash_credential(pair.access_token) != token["replacement_access_hash"]
        ):
            return None
        replacement = conn.execute(
            """SELECT 1 FROM refresh_tokens
               WHERE hash = ? AND device_session_id = ? AND used_at IS NULL""",
            (token["replaced_by_hash"], token["device_session_id"]),
        ).fetchone()
        return pair if replacement is not None else None

    def authenticate(self, access_token: str) -> DeviceSession | None:
        """Authenticate for service callers which only need success or failure."""

        try:
            return self.authenticate_access_token(access_token)
        except SessionError:
            return None

    def authenticate_access_token(self, access_token: str) -> DeviceSession:
        """Authenticate an access token while preserving revoked-session state."""

        return self.authenticate_access_token_with_expiry(access_token).session

    def authenticate_access_token_with_expiry(
        self,
        access_token: str,
    ) -> AccessTokenAuthentication:
        """Authenticate an access token and retain its absolute expiry."""

        with self._refresh_lock:
            self._evict_expired_grace()
        if not looks_like("kat", access_token):
            raise SessionError("invalid_grant")
        with self._db.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            now = self._clock.now()
            row = conn.execute(
                """SELECT s.*, t.expires_at AS access_expires_at,
                          u.status AS user_status
                   FROM access_tokens AS t
                   JOIN device_sessions AS s ON s.id = t.device_session_id
                   JOIN users AS u ON u.id = s.user_id
                   WHERE t.hash = ?""",
                (hash_credential(access_token),),
            ).fetchone()
            if row is None:
                raise SessionError("invalid_grant")
            if row["revoked_at"] is not None or row["user_status"] != UserStatus.ACTIVE:
                raise SessionError("session_revoked")
            access_expires_at = datetime.fromisoformat(row["access_expires_at"])
            if (
                access_expires_at <= now
                or datetime.fromisoformat(row["expires_at"]) <= now
            ):
                raise SessionError("invalid_grant")
            if self._touch_session(conn, row, now):
                row = conn.execute("SELECT * FROM device_sessions WHERE id = ?", (row["id"],)).fetchone()
            return AccessTokenAuthentication(
                session=self._device(row),
                expires_at=access_expires_at,
            )

    def list_devices(self, user_id: str) -> list[DeviceSession]:
        with self._refresh_lock:
            self._evict_expired_grace()
        with self._db.connect() as conn:
            rows = conn.execute(
                """SELECT * FROM device_sessions WHERE user_id = ? AND revoked_at IS NULL
                     AND julianday(expires_at) > julianday(?)
                   ORDER BY julianday(last_seen_at) DESC, id""",
                (user_id, format_utc(self._clock.now())),
            ).fetchall()
        return [self._device(row) for row in rows]

    def revoke_device(self, actor_user_id: str, device_session_id: str, reason: str) -> bool:
        with self._refresh_lock:
            self._evict_expired_grace()
        with self._db.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute(
                "SELECT * FROM device_sessions WHERE id = ? AND user_id = ?",
                (device_session_id, actor_user_id),
            ).fetchone()
            if row is None:
                return False
            self._revoke_device(conn, row, reason, "device.revoked")
        return True

    def sign_out(self, device_session_id: str) -> None:
        with self._refresh_lock:
            self._evict_expired_grace()
        with self._db.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute(
                "SELECT * FROM device_sessions WHERE id = ?", (device_session_id,),
            ).fetchone()
            if row is not None:
                self._revoke_device(conn, row, "signed_out", "device.signed_out")

    def _revoke_device(self, conn: sqlite3.Connection, row: sqlite3.Row, reason: str, action: str) -> None:
        changed = conn.execute(
            """UPDATE device_sessions SET revoked_at = ?, revoked_reason = ?
               WHERE id = ? AND revoked_at IS NULL""",
            (format_utc(self._clock.now()), reason, row["id"]),
        ).rowcount
        if changed:
            self._audit.record(
                conn, action=action, actor_user_id=row["user_id"],
                device_session_id=row["id"], target_type="device_session", target_id=row["id"],
                details={"reason": reason},
            )

    def revoke_all_devices(
        self,
        user_id: str,
        reason: str,
        *,
        actor_user_id: str | None,
    ) -> int:
        with self._refresh_lock:
            self._evict_expired_grace()
        with self._db.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            count = revoke_user_sessions(conn, user_id, reason, format_utc(self._clock.now()))
            self._audit.record(
                conn, action="device.revoked", actor_user_id=actor_user_id,
                target_type="user", target_id=user_id, details={"reason": reason, "count": count},
            )
        return count

    def start_web_session(self, user_id: str) -> tuple[str, str]:
        with self._refresh_lock:
            self._evict_expired_grace()
        with self._db.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            user = self._get_user(conn, user_id)
            if user is None or user.status is not UserStatus.ACTIVE:
                raise SessionError("session_revoked")
            cookie = new_credential("kws")
            csrf_secret = secrets.token_hex(32)
            now = self._clock.now()
            conn.execute(
                """INSERT INTO web_sessions (hash, user_id, csrf_secret, created_at, expires_at)
                   VALUES (?, ?, ?, ?, ?)""",
                (cookie.hash, user_id, csrf_secret, format_utc(now), format_utc(now + timedelta(hours=12))),
            )
        return cookie.plaintext, csrf_secret

    def get_web_session(self, cookie_value: str) -> WebSession | None:
        with self._refresh_lock:
            self._evict_expired_grace()
        if not looks_like("kws", cookie_value):
            return None
        with self._db.connect() as conn:
            row = conn.execute(
                """SELECT s.hash, s.user_id, s.csrf_secret, s.expires_at FROM web_sessions AS s
                   JOIN users AS u ON u.id = s.user_id
                   WHERE s.hash = ? AND s.revoked_at IS NULL
                     AND julianday(s.expires_at) > julianday(?) AND u.status = 'active'""",
                (hash_credential(cookie_value), format_utc(self._clock.now())),
            ).fetchone()
        return None if row is None else WebSession(**dict(row))

    def end_web_session(self, cookie_value: str) -> None:
        with self._refresh_lock:
            self._evict_expired_grace()
        if not looks_like("kws", cookie_value):
            return
        with self._db.connect() as conn:
            conn.execute(
                "UPDATE web_sessions SET revoked_at = ? WHERE hash = ? AND revoked_at IS NULL",
                (format_utc(self._clock.now()), hash_credential(cookie_value)),
            )

    @staticmethod
    def _get_user(conn: sqlite3.Connection, user_id: str | None) -> User | None:
        row = conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
        if row is None:
            return None
        return User(
            id=row["id"], email=row["email"], display_name=row["display_name"],
            role=Role(row["role"]), status=UserStatus(row["status"]), plan=row["plan"],
            quota_bytes=row["quota_bytes"], used_bytes=row["used_bytes"],
        )

    @staticmethod
    def _device(row: sqlite3.Row) -> DeviceSession:
        return DeviceSession(
            id=row["id"], user_id=row["user_id"], name=row["name"], platform=row["platform"],
            created_at=row["created_at"], last_seen_at=row["last_seen_at"],
            expires_at=row["expires_at"], revoked_at=row["revoked_at"],
        )

    @staticmethod
    def _touch_session(conn: sqlite3.Connection, session: sqlite3.Row, now: datetime) -> bool:
        # SQLite julianday rounds sub-millisecond values, which can otherwise
        # write just before the full 60 seconds have elapsed.
        if now - datetime.fromisoformat(session["last_seen_at"]) < timedelta(seconds=60):
            return False
        return conn.execute(
            """UPDATE device_sessions SET last_seen_at = ?
               WHERE id = ? AND last_seen_at = ?""",
            (format_utc(now), session["id"], session["last_seen_at"]),
        ).rowcount == 1

    @staticmethod
    def _store_pair(
        conn: sqlite3.Connection, session_id: str, user: User, now: datetime,
        access: Credential, refresh: Credential,
    ) -> TokenPair:
        conn.execute(
            "INSERT INTO access_tokens (hash, device_session_id, expires_at) VALUES (?, ?, ?)",
            (access.hash, session_id, format_utc(now + timedelta(seconds=_ACCESS_SECONDS))),
        )
        conn.execute(
            "INSERT INTO refresh_tokens (hash, device_session_id, issued_at) VALUES (?, ?, ?)",
            (refresh.hash, session_id, format_utc(now)),
        )
        return TokenPair(
            access_token=access.plaintext, refresh_token=refresh.plaintext,
            device_session_id=session_id, user=user,
        )
