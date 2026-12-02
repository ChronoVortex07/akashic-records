"""Immutable account-domain values shared by authentication and administration."""

from __future__ import annotations

from dataclasses import dataclass
from enum import StrEnum
from typing import Literal


class Role(StrEnum):
    OWNER = "owner"
    ADMIN = "admin"
    MEMBER = "member"


class UserStatus(StrEnum):
    PENDING = "pending"
    ACTIVE = "active"
    SUSPENDED = "suspended"
    DELETED = "deleted"


@dataclass(frozen=True)
class User:
    id: str
    email: str | None
    display_name: str
    role: Role
    status: UserStatus
    plan: str
    quota_bytes: int
    used_bytes: int


@dataclass(frozen=True)
class VerifiedIdentity:
    provider: str
    subject: str
    email: str | None
    email_verified: bool
    display_name: str | None
    trusted_for_linking: bool


@dataclass(frozen=True)
class SignInOutcome:
    kind: Literal[
        "active",
        "pending",
        "suspended",
        "invite_required",
        "link_conflict",
    ]
    user: User | None
