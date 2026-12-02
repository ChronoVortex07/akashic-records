"""Accounts domain models and transactional service."""

from .email import normalize_email
from .models import Role, SignInOutcome, User, UserStatus, VerifiedIdentity
from .service import AccountService, AccountsError, revoke_user_sessions

__all__ = [
    "AccountService",
    "AccountsError",
    "Role",
    "SignInOutcome",
    "User",
    "UserStatus",
    "VerifiedIdentity",
    "normalize_email",
    "revoke_user_sessions",
]
