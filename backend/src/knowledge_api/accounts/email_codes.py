"""Request and verify single-use email sign-in codes."""

from __future__ import annotations

import hmac
import logging
import re
from datetime import datetime, timedelta

from knowledge_api.clock import Clock, format_utc
from knowledge_api.credentials import keyed_hash, new_email_code
from knowledge_api.db import Database
from knowledge_api.ratelimit import RateLimiter

from .email import normalize_email
from .mailer import Mailer
from .models import VerifiedIdentity
from .sessions import Flow

_SUBJECT = "Your Akashic Records sign-in code"
_CODE = re.compile(r"[0-9]{6}")
_log = logging.getLogger("knowledge_api.accounts.email_codes")


class EmailCodes:
    def __init__(
        self,
        db: Database,
        mailer: Mailer,
        limiter: RateLimiter,
        clock: Clock,
        secret_key: bytes,
    ) -> None:
        self._db = db
        self._mailer = mailer
        self._limiter = limiter
        self._clock = clock
        self._secret_key = secret_key

    def request(self, flow: Flow, raw_email: str) -> None:
        email = normalize_email(raw_email)
        if email is None:
            raise ValueError("invalid email address")
        if not self._limiter.allow_all(
            (
                (f"email-addr:{email}", 3, 900),
                ("email-all", 30, 3600),
            )
        ):
            return

        code = new_email_code()
        now = self._clock.now()
        code_hash = keyed_hash(
            self._secret_key, f"email-code:{flow.id_hash}:{code}"
        )
        with self._db.connect() as conn:
            stored = conn.execute(
                """UPDATE auth_flows
                   SET email = ?, email_code_hash = ?, email_code_expires_at = ?,
                       email_code_attempts = 0
                   WHERE id_hash = ?""",
                (
                    email,
                    code_hash,
                    format_utc(now + timedelta(seconds=600)),
                    flow.id_hash,
                ),
            ).rowcount
        if stored != 1:
            return

        body = (
            f"Your sign-in code is {code}. It expires in 10 minutes. "
            "If you didn't try to sign in, ignore this email."
        )
        try:
            self._mailer.send(email, _SUBJECT, body)
        except Exception:
            _log.error("email code delivery failed")

    def verify(self, flow: Flow, code: str) -> VerifiedIdentity | None:
        identity, _ = self.verify_attempt(flow, code)
        return identity

    def verify_attempt(
        self,
        flow: Flow,
        code: str,
    ) -> tuple[VerifiedIdentity | None, bool]:
        """Verify once and report whether this call consumed an attempt."""

        email: str | None = None
        with self._db.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute(
                """SELECT email, email_code_hash, email_code_expires_at,
                          email_code_attempts
                   FROM auth_flows WHERE id_hash = ?""",
                (flow.id_hash,),
            ).fetchone()
            if (
                row is None
                or row["email_code_hash"] is None
                or row["email_code_attempts"] >= 5
            ):
                return None, False

            stored_hash = row["email_code_hash"]
            expires_at = row["email_code_expires_at"]
            email = row["email"]
            matches = not (
                expires_at is None
                or email is None
                or datetime.fromisoformat(expires_at) <= self._clock.now()
                or _CODE.fullmatch(code) is None
                or not hmac.compare_digest(
                    stored_hash,
                    keyed_hash(
                        self._secret_key,
                        f"email-code:{flow.id_hash}:{code}",
                    ),
                )
            )
            attempts = row["email_code_attempts"] + 1
            conn.execute(
                """UPDATE auth_flows
                   SET email_code_attempts = ?, email_code_hash = ?
                   WHERE id_hash = ?""",
                (
                    attempts,
                    None if matches or attempts >= 5 else stored_hash,
                    flow.id_hash,
                ),
            )
            if not matches:
                return None, True

        return (
            VerifiedIdentity(
                provider="email",
                subject=email,
                email=email,
                email_verified=True,
                display_name=None,
                trusted_for_linking=True,
            ),
            True,
        )
