"""Transactional security audit log storage and pagination."""

from __future__ import annotations

import json
import sqlite3
from dataclasses import dataclass

from knowledge_api.clock import Clock, format_utc
from knowledge_api.db import Database

AuditDetail = str | int | bool

_SENSITIVE_KEY_PARTS = ("token", "code", "secret", "password")


@dataclass(frozen=True)
class AuditEvent:
    seq: int
    at: str
    actor_user_id: str | None
    device_session_id: str | None
    action: str
    target_type: str | None
    target_id: str | None
    details: dict[str, AuditDetail]


class AuditLog:
    def __init__(self, db: Database, clock: Clock) -> None:
        self._db = db
        self._clock = clock

    def record(
        self,
        conn: sqlite3.Connection,
        *,
        action: str,
        actor_user_id: str | None,
        device_session_id: str | None = None,
        target_type: str | None = None,
        target_id: str | None = None,
        details: dict[str, AuditDetail] | None = None,
    ) -> None:
        """Write through ``conn`` without changing the caller's transaction."""

        validated_details = self._validate_details(details)
        conn.execute(
            """INSERT INTO audit_events
               (at, actor_user_id, device_session_id, action, target_type,
                target_id, details_json)
               VALUES (?, ?, ?, ?, ?, ?, ?)""",
            (
                format_utc(self._clock.now()),
                actor_user_id,
                device_session_id,
                action,
                target_type,
                target_id,
                json.dumps(validated_details, sort_keys=True, separators=(",", ":")),
            ),
        )

    def page(
        self,
        *,
        before_seq: int | None,
        limit: int = 50,
    ) -> list[AuditEvent]:
        """Return an exclusive sequence-number page, newest event first."""

        if limit < 0:
            raise ValueError("audit page limit cannot be negative")
        where = "" if before_seq is None else "WHERE seq < ?"
        parameters: tuple[int, ...]
        if before_seq is None:
            parameters = (limit,)
        else:
            parameters = (before_seq, limit)
        with self._db.connect() as connection:
            rows = connection.execute(
                f"""SELECT seq, at, actor_user_id, device_session_id, action,
                           target_type, target_id, details_json
                    FROM audit_events
                    {where}
                    ORDER BY seq DESC
                    LIMIT ?""",
                parameters,
            ).fetchall()

        return [
            AuditEvent(
                seq=row["seq"],
                at=row["at"],
                actor_user_id=row["actor_user_id"],
                device_session_id=row["device_session_id"],
                action=row["action"],
                target_type=row["target_type"],
                target_id=row["target_id"],
                details=json.loads(row["details_json"]),
            )
            for row in rows
        ]

    @staticmethod
    def _validate_details(
        details: dict[str, AuditDetail] | None,
    ) -> dict[str, AuditDetail]:
        if details is None:
            return {}
        validated: dict[str, AuditDetail] = {}
        for key, value in details.items():
            if not isinstance(key, str):
                raise ValueError("audit detail keys must be strings")
            lowered = key.lower()
            if any(part in lowered for part in _SENSITIVE_KEY_PARTS):
                raise ValueError("audit detail keys cannot contain sensitive names")
            if type(value) not in (str, int, bool):
                raise ValueError("audit detail values must be strings, integers, or booleans")
            validated[key] = value
        return validated
