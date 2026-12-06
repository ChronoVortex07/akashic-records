from __future__ import annotations

from dataclasses import replace
from datetime import timedelta
from pathlib import Path

import pytest

from knowledge_api import cli
from knowledge_api.accounts.email import normalize_email
from knowledge_api.accounts.models import Role, User, UserStatus, VerifiedIdentity
from knowledge_api.accounts.service import AccountService, AccountsError, revoke_user_sessions
from knowledge_api.audit import AuditLog
from knowledge_api.clock import format_utc
from knowledge_api.config import Settings
from knowledge_api.credentials import hash_credential
from knowledge_api.db import Database
from tests.conftest import FakeClock


@pytest.mark.parametrize("status", ["waiting", "active", "declined", "withdrawn", "expired", "removed", "left"])
@pytest.mark.parametrize("email_only", [False, True])
def test_delete_grantee_removes_shares_and_copied_email(svc, db, clock, status, email_only):
    from tests.conftest import make_share
    from tests.test_sync_documents import _insert_vault

    owner = insert_user(db, clock, "01" * 16, role=Role.OWNER, email="owner@example.com")
    grantee = insert_user(db, clock, "02" * 16, email="grantee@example.com")
    other = insert_user(db, clock, "03" * 16, email="other@example.com")
    vault = "10" * 16
    _insert_vault(db, clock, vault, owner.id)
    share = make_share(db, vault, grantee.id, "editor", status)
    if email_only:
        with db.connect() as conn:
            conn.execute("UPDATE vault_shares SET user_id = NULL WHERE id = ?", (share,))
    retained = make_share(db, vault, other.id, "viewer")

    svc.delete(owner, grantee.id)

    with db.connect() as conn:
        assert [r["id"] for r in conn.execute("SELECT id FROM vault_shares")] == [retained]
        assert conn.execute("SELECT email FROM users WHERE id = ?", (grantee.id,)).fetchone()[0] is None


@pytest.fixture
def clock() -> FakeClock:
    return FakeClock()


@pytest.fixture
def db(tmp_path: Path) -> Database:
    database = Database(tmp_path / "accounts.db")
    database.migrate()
    return database


@pytest.fixture
def settings(tmp_path: Path) -> Settings:
    return Settings(data_dir=tmp_path, join_mode="open", default_quota_bytes=4096)


@pytest.fixture
def audit(db: Database, clock: FakeClock) -> AuditLog:
    return AuditLog(db, clock)


@pytest.fixture
def svc(
    db: Database,
    audit: AuditLog,
    clock: FakeClock,
    settings: Settings,
) -> AccountService:
    return AccountService(db, audit, clock, settings)


def identity(
    subject: str,
    *,
    provider: str = "google",
    email: str | None = None,
    verified: bool = True,
    display_name: str | None = None,
    trusted: bool = True,
) -> VerifiedIdentity:
    return VerifiedIdentity(
        provider=provider,
        subject=subject,
        email=email,
        email_verified=verified,
        display_name=display_name,
        trusted_for_linking=trusted,
    )


def resolve(
    service: AccountService,
    database: Database,
    asserted_identity: VerifiedIdentity,
    *,
    invite_id: str | None = None,
    link_user_id: str | None = None,
):
    with database.connect() as connection:
        return service.resolve_sign_in(
            connection,
            asserted_identity,
            invite_id=invite_id,
            link_user_id=link_user_id,
        )


def insert_user(
    database: Database,
    clock: FakeClock,
    user_id: str,
    *,
    email: str | None = None,
    display_name: str | None = None,
    role: Role = Role.MEMBER,
    status: UserStatus = UserStatus.ACTIVE,
    quota_bytes: int = 4096,
) -> User:
    now = format_utc(clock.now())
    name = display_name or user_id
    with database.connect() as connection:
        connection.execute(
            """INSERT INTO users
               (id, email, display_name, role, status, plan, quota_bytes,
                used_bytes, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, 'default', ?, 0, ?, ?)""",
            (user_id, email, name, role, status, quota_bytes, now, now),
        )
    return User(
        id=user_id,
        email=email,
        display_name=name,
        role=role,
        status=status,
        plan="default",
        quota_bytes=quota_bytes,
        used_bytes=0,
    )


def insert_identity(
    database: Database,
    clock: FakeClock,
    user_id: str,
    asserted_identity: VerifiedIdentity,
) -> None:
    with database.connect() as connection:
        connection.execute(
            """INSERT INTO identities
               (id, user_id, provider, subject, email, email_verified,
                created_at, last_used_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, NULL)""",
            (
                f"identity-{asserted_identity.subject}",
                user_id,
                asserted_identity.provider,
                asserted_identity.subject,
                asserted_identity.email,
                asserted_identity.email_verified,
                format_utc(clock.now()),
            ),
        )


def error_code(exc: pytest.ExceptionInfo[AccountsError]) -> str:
    return exc.value.code


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        (" Alex@Example.COM ", "alex@example.com"),
        ("a@b", None),
        ("", None),
        ("missing-at", None),
        ("a@@example.com", None),
        ("@example.com", None),
        ("alex@", None),
        ("a b@example.com", None),
        ("a\tb@example.com", None),
        ("a\x00b@example.com", None),
        (f"{'a' * 250}@x.com", None),
    ],
)
def test_email_normalisation(raw: str, expected: str | None) -> None:
    assert normalize_email(raw) == expected


@pytest.mark.parametrize(
    "raw",
    [
        "victim@example.com,localuser",
        "a@b.com <c@d.com>",
        '"a,b"@example.com',
        "a@b@c.com",
        "a@localhost",
        "a..b@example.com",
        ".a@example.com",
        "a@-example.com",
        "ä@example.com",
        "K@example.com",
    ],
)
def test_email_normalisation_rejects_non_plain_addr_spec(raw: str) -> None:
    assert normalize_email(raw) is None


def test_create_owner_normalises_email_and_only_allows_one(svc: AccountService) -> None:
    owner = svc.create_owner(" Owner@Example.COM ", "  Operator  ")

    assert owner.email == "owner@example.com"
    assert owner.display_name == "Operator"
    assert owner.role is Role.OWNER
    assert owner.status is UserStatus.ACTIVE

    with pytest.raises(AccountsError) as caught:
        svc.create_owner("second@example.com", "Second")
    assert error_code(caught) == "conflict"

    with pytest.raises(ValueError, match="invalid email"):
        AccountService.create_owner(svc, "bad address", "Bad")


def test_known_identity_updates_last_used_and_ignores_invite(
    svc: AccountService,
    db: Database,
    clock: FakeClock,
) -> None:
    alex = insert_user(db, clock, "alex", email="alex@example.com")
    asserted = identity("alex-subject", email="alex@example.com")
    insert_identity(db, clock, alex.id, asserted)
    clock.advance(5)

    outcome = resolve(svc, db, asserted, invite_id="not-an-invite")

    assert outcome.kind == "active" and outcome.user == alex
    with db.connect() as connection:
        last_used = connection.execute(
            "SELECT last_used_at FROM identities WHERE subject = ?",
            (asserted.subject,),
        ).fetchone()[0]
    assert last_used == "2026-01-01T00:00:05Z"


def test_email_normalisation_matches_existing_identity(
    svc: AccountService,
    db: Database,
    clock: FakeClock,
) -> None:
    alex = insert_user(db, clock, "alex", email="alex@example.com")

    outcome = resolve(
        svc,
        db,
        identity("google-alex", email=" Alex@Example.COM", verified=True),
    )

    assert outcome.kind == "active" and outcome.user is not None
    assert outcome.user.id == alex.id


def test_unverified_email_never_auto_links(
    svc: AccountService,
    db: Database,
    clock: FakeClock,
) -> None:
    alex = insert_user(db, clock, "alex", email="alex@example.com")

    outcome = resolve(
        svc,
        db,
        identity("unverified", email="alex@example.com", verified=False),
    )

    assert outcome.kind == "active" and outcome.user is not None
    assert outcome.user.id != alex.id
    assert outcome.user.email is None


def test_untrusted_provider_never_auto_links(
    svc: AccountService,
    db: Database,
    clock: FakeClock,
) -> None:
    alex = insert_user(db, clock, "alex", email="alex@example.com")
    asserted = identity(
        "untrusted",
        provider="oidc:work",
        email=" Alex@Example.COM ",
        verified=True,
        trusted=False,
    )

    outcome = resolve(svc, db, asserted)

    assert outcome.kind == "active" and outcome.user is not None
    assert outcome.user.id != alex.id
    assert outcome.user.email is None
    with db.connect() as connection:
        stored = connection.execute(
            "SELECT email FROM identities WHERE provider = ? AND subject = ?",
            (asserted.provider, asserted.subject),
        ).fetchone()[0]
    assert stored == " Alex@Example.COM "


def test_untrusted_verified_email_cannot_capture_later_trusted_sign_in(
    svc: AccountService,
    db: Database,
) -> None:
    untrusted = resolve(
        svc,
        db,
        identity(
            "untrusted-victim",
            provider="oidc:work",
            email="victim@example.com",
            verified=True,
            trusted=False,
        ),
    )
    assert untrusted.kind == "active" and untrusted.user is not None
    assert untrusted.user.email is None

    trusted = resolve(
        svc,
        db,
        identity(
            "google-victim",
            provider="google",
            email="victim@example.com",
            verified=True,
            trusted=True,
        ),
    )

    assert trusted.kind == "active" and trusted.user is not None
    assert trusted.user.id != untrusted.user.id
    assert trusted.user.email == "victim@example.com"


@pytest.mark.parametrize("join_mode", ["open", "approval", "invite"])
@pytest.mark.parametrize("provider", ["email", "google"])
def test_trusted_unknown_identity_matching_suspended_user_is_denied_without_writes(
    db: Database,
    audit: AuditLog,
    clock: FakeClock,
    settings: Settings,
    join_mode: str,
    provider: str,
) -> None:
    suspended = insert_user(
        db,
        clock,
        "suspended",
        email="alex@example.com",
        status=UserStatus.SUSPENDED,
    )
    service = AccountService(
        db,
        audit,
        clock,
        replace(settings, join_mode=join_mode),
    )
    asserted = identity(
        "alex@example.com" if provider == "email" else "new-google-subject",
        provider=provider,
        email=" Alex@Example.COM ",
        verified=True,
        trusted=True,
    )
    with db.connect() as connection:
        before = {
            table: connection.execute(f"SELECT count(*) FROM {table}").fetchone()[0]
            for table in ("users", "identities", "enrolment_requests", "audit_events")
        }
        outcome = service.resolve_sign_in(
            connection,
            asserted,
            invite_id=None,
            link_user_id=None,
            record_sign_in=False,
        )
        after = {
            table: connection.execute(f"SELECT count(*) FROM {table}").fetchone()[0]
            for table in before
        }

    assert outcome.kind == "suspended"
    assert outcome.user == suspended
    assert after == before


def test_new_user_profile_and_verified_unique_email(
    svc: AccountService,
    db: Database,
) -> None:
    long_name = f"  {'N' * 80}  "
    named = resolve(
        svc,
        db,
        identity("named", email=" Named@Example.COM ", display_name=long_name),
    )
    local_part = resolve(
        svc,
        db,
        identity("local", email=" Local.Part@Example.COM ", display_name="  "),
    )
    fallback = resolve(svc, db, identity("fallback", email=None))

    assert named.user is not None
    assert named.user.email == "named@example.com"
    assert named.user.display_name == "N" * 64
    assert local_part.user is not None and local_part.user.display_name == "local.part"
    assert fallback.user is not None and fallback.user.display_name == "New user"


def test_approval_mode_creates_pending_request_and_caps_at_fifty(
    db: Database,
    audit: AuditLog,
    clock: FakeClock,
    settings: Settings,
) -> None:
    service = AccountService(db, audit, clock, replace(settings, join_mode="approval"))
    first = resolve(service, db, identity("first", email="first@example.com"))

    assert first.kind == "pending" and first.user is not None
    assert first.user.status is UserStatus.PENDING
    with db.connect() as connection:
        request = connection.execute(
            "SELECT status FROM enrolment_requests WHERE user_id = ?",
            (first.user.id,),
        ).fetchone()
    assert request[0] == "pending"

    for number in range(49):
        insert_user(
            db,
            clock,
            f"pending-{number}",
            status=UserStatus.PENDING,
        )
    with db.connect() as connection:
        before = {
            table: connection.execute(f"SELECT count(*) FROM {table}").fetchone()[0]
            for table in ("users", "identities", "enrolment_requests", "audit_events")
        }
        capped = service.resolve_sign_in(
            connection,
            identity("capped", email="capped@example.com"),
            invite_id=None,
            link_user_id=None,
        )
        after = {
            table: connection.execute(f"SELECT count(*) FROM {table}").fetchone()[0]
            for table in before
        }

    assert capped.kind == "pending" and capped.user is None
    assert after == before


def test_invite_mode_requires_valid_invite_without_writes(
    db: Database,
    audit: AuditLog,
    clock: FakeClock,
    settings: Settings,
) -> None:
    service = AccountService(db, audit, clock, replace(settings, join_mode="invite"))

    with db.connect() as connection:
        before = connection.total_changes
        outcome = service.resolve_sign_in(
            connection,
            identity("stranger", email="stranger@example.com"),
            invite_id="missing",
            link_user_id=None,
        )
        changed = connection.total_changes - before

    assert outcome.kind == "invite_required" and outcome.user is None
    assert changed == 0


@pytest.mark.parametrize("join_mode", ["open", "approval", "invite"])
def test_valid_invite_admits_active_user_in_every_join_mode(
    db: Database,
    audit: AuditLog,
    clock: FakeClock,
    settings: Settings,
    join_mode: str,
) -> None:
    owner = insert_user(db, clock, "owner", role=Role.OWNER)
    service = AccountService(db, audit, clock, replace(settings, join_mode=join_mode))
    invite_id, plaintext = service.create_invite(owner)

    assert service.find_invite(plaintext) == invite_id
    outcome = resolve(
        service,
        db,
        identity(f"invited-{join_mode}", email=f"{join_mode}@example.com"),
        invite_id=invite_id,
    )

    assert outcome.kind == "active" and outcome.user is not None
    with db.connect() as connection:
        invite = connection.execute(
            "SELECT code_hash, used_by, used_at FROM invites WHERE id = ?",
            (invite_id,),
        ).fetchone()
        actions = [
            row[0]
            for row in connection.execute(
                "SELECT action FROM audit_events WHERE target_id = ? ORDER BY seq",
                (invite_id,),
            )
        ]
    assert plaintext not in invite[0]
    assert invite[0] == hash_credential(plaintext)
    assert invite[1] == outcome.user.id and invite[2] is not None
    assert service.find_invite(plaintext) is None
    assert actions == ["invite.created", "invite.used"]


def test_find_invite_rejects_malformed_revoked_and_expired_codes(
    svc: AccountService,
    db: Database,
    clock: FakeClock,
) -> None:
    owner = insert_user(db, clock, "owner", role=Role.OWNER)
    expired_id, expired = svc.create_invite(owner, ttl_days=1)
    revoked_id, revoked = svc.create_invite(owner)

    assert svc.find_invite("not-a-credential") is None
    assert svc.find_invite(expired) == expired_id
    clock.advance(timedelta(days=1).total_seconds())
    assert svc.find_invite(expired) is None
    svc.revoke_invite(owner, revoked_id)
    assert svc.find_invite(revoked) is None


def test_invite_expiry_handles_optional_fractional_seconds(
    svc: AccountService,
    db: Database,
    clock: FakeClock,
) -> None:
    owner = insert_user(db, clock, "owner", role=Role.OWNER)
    invite_id, plaintext = svc.create_invite(owner)
    with db.connect() as connection:
        connection.execute(
            "UPDATE invites SET expires_at = '2026-01-01T00:00:00Z' WHERE id = ?",
            (invite_id,),
        )
    clock.advance(0.5)

    assert svc.find_invite(plaintext) is None


def test_explicit_linking_and_conflict_are_atomic(
    svc: AccountService,
    db: Database,
    clock: FakeClock,
) -> None:
    alex = insert_user(db, clock, "alex")
    casey = insert_user(db, clock, "casey")
    asserted = identity("secondary", provider="oidc:work", trusted=False)

    linked = resolve(svc, db, asserted, link_user_id=alex.id)
    repeated = resolve(svc, db, asserted, link_user_id=alex.id)
    with db.connect() as connection:
        before = connection.total_changes
        conflict = svc.resolve_sign_in(
            connection,
            asserted,
            invite_id=None,
            link_user_id=casey.id,
        )
        changed = connection.total_changes - before

    assert linked.kind == "active" and linked.user == alex
    assert repeated.kind == "active" and repeated.user == alex
    assert conflict.kind == "link_conflict" and conflict.user is None
    assert changed == 0


def test_link_unknown_or_deleted_user_is_a_zero_write_conflict(
    svc: AccountService,
    db: Database,
    clock: FakeClock,
) -> None:
    deleted = insert_user(db, clock, "deleted", status=UserStatus.DELETED)

    for target_id in ("missing", deleted.id):
        with db.connect() as connection:
            before = connection.total_changes
            outcome = svc.resolve_sign_in(
                connection,
                identity(f"for-{target_id}"),
                invite_id=None,
                link_user_id=target_id,
            )
            assert connection.total_changes - before == 0
        assert outcome.kind == "link_conflict" and outcome.user is None


def test_owner_and_admin_permissions_reread_actor_from_database(
    svc: AccountService,
    db: Database,
    clock: FakeClock,
) -> None:
    owner = insert_user(db, clock, "owner", role=Role.OWNER)
    admin = insert_user(db, clock, "admin", role=Role.ADMIN)
    member = insert_user(db, clock, "member")
    forged_owner = replace(member, role=Role.OWNER)

    with pytest.raises(AccountsError) as forged:
        svc.set_role(forged_owner, member.id, Role.ADMIN)
    assert error_code(forged) == "forbidden"

    with pytest.raises(AccountsError) as admin_target:
        svc.suspend(admin, owner.id)
    assert error_code(admin_target) == "forbidden"

    svc.set_role(owner, member.id, Role.ADMIN)
    assert svc.get_user(member.id).role is Role.ADMIN  # type: ignore[union-attr]

    with db.connect() as connection:
        connection.execute("UPDATE users SET status = 'suspended' WHERE id = ?", (admin.id,))
    with pytest.raises(AccountsError) as stale_status:
        svc.create_invite(admin)
    assert error_code(stale_status) == "forbidden"


def test_admin_cannot_suspend_owner_or_admin(
    svc: AccountService,
    db: Database,
    clock: FakeClock,
) -> None:
    owner = insert_user(db, clock, "owner", role=Role.OWNER)
    first_admin = insert_user(db, clock, "admin-1", role=Role.ADMIN)
    second_admin = insert_user(db, clock, "admin-2", role=Role.ADMIN)

    for target in (owner, second_admin):
        with pytest.raises(AccountsError) as caught:
            svc.suspend(first_admin, target.id)
        assert error_code(caught) == "forbidden"


def test_owner_cannot_be_mutated_except_own_quota(
    svc: AccountService,
    db: Database,
    clock: FakeClock,
) -> None:
    owner = insert_user(db, clock, "owner", role=Role.OWNER)

    for operation in (
        lambda: svc.suspend(owner, owner.id),
        lambda: svc.delete(owner, owner.id),
        lambda: svc.set_role(owner, owner.id, Role.MEMBER),
    ):
        with pytest.raises(AccountsError) as caught:
            operation()
        assert error_code(caught) == "forbidden"

    svc.set_quota(owner, owner.id, 8192)
    assert svc.get_user(owner.id).quota_bytes == 8192  # type: ignore[union-attr]


def test_approve_and_reject_pending_enrolments(
    db: Database,
    audit: AuditLog,
    clock: FakeClock,
    settings: Settings,
) -> None:
    owner = insert_user(db, clock, "owner", role=Role.OWNER)
    service = AccountService(db, audit, clock, replace(settings, join_mode="approval"))
    approved = resolve(service, db, identity("approved"))
    rejected = resolve(service, db, identity("rejected"))
    assert approved.user is not None and rejected.user is not None

    service.approve(owner, approved.user.id)
    service.reject(owner, rejected.user.id)

    assert service.get_user(approved.user.id).status is UserStatus.ACTIVE  # type: ignore[union-attr]
    tombstone = service.get_user(rejected.user.id)
    assert tombstone is not None
    assert tombstone.status is UserStatus.DELETED
    assert tombstone.email is None and tombstone.display_name == "Deleted user"
    with db.connect() as connection:
        requests = dict(
            connection.execute(
                "SELECT user_id, status FROM enrolment_requests ORDER BY user_id"
            ).fetchall()
        )
        rejected_identities = connection.execute(
            "SELECT count(*) FROM identities WHERE user_id = ?",
            (rejected.user.id,),
        ).fetchone()[0]
    assert requests == {approved.user.id: "approved", rejected.user.id: "rejected"}
    assert rejected_identities == 0

    with pytest.raises(AccountsError) as no_pending:
        service.approve(owner, approved.user.id)
    assert error_code(no_pending) == "conflict"


def test_deleted_user_is_tombstoned_and_sessions_revoked(
    svc: AccountService,
    db: Database,
    clock: FakeClock,
) -> None:
    owner = insert_user(db, clock, "owner", role=Role.OWNER)
    target = insert_user(db, clock, "target", email="target@example.com")
    insert_identity(db, clock, target.id, identity("target", email=target.email))
    now = format_utc(clock.now())
    with db.connect() as connection:
        connection.execute(
            """INSERT INTO device_sessions
               (id, user_id, created_at, last_seen_at, expires_at)
               VALUES ('device', ?, ?, ?, ?)""",
            (target.id, now, now, "2027-01-01T00:00:00Z"),
        )
        connection.execute(
            """INSERT INTO web_sessions
               (hash, user_id, csrf_secret, created_at, expires_at)
               VALUES ('web', ?, 'csrf', ?, ?)""",
            (target.id, now, "2027-01-01T00:00:00Z"),
        )

    svc.delete(owner, target.id)

    deleted = svc.get_user(target.id)
    assert deleted is not None
    assert deleted.status is UserStatus.DELETED
    assert deleted.email is None and deleted.display_name == "Deleted user"
    with db.connect() as connection:
        device = connection.execute(
            "SELECT revoked_at, revoked_reason FROM device_sessions WHERE id = 'device'"
        ).fetchone()
        web = connection.execute(
            "SELECT revoked_at FROM web_sessions WHERE hash = 'web'"
        ).fetchone()
        identities = connection.execute(
            "SELECT count(*) FROM identities WHERE user_id = ?", (target.id,)
        ).fetchone()[0]
    assert device[0] is not None and device[1] == "user_deleted"
    assert web[0] is not None and identities == 0

    with pytest.raises(AccountsError) as repeated:
        svc.delete(owner, target.id)
    assert error_code(repeated) == "conflict"


def test_suspend_reactivate_and_shared_revocation_helper(
    svc: AccountService,
    db: Database,
    clock: FakeClock,
) -> None:
    owner = insert_user(db, clock, "owner", role=Role.OWNER)
    target = insert_user(db, clock, "target")
    now = format_utc(clock.now())
    with db.connect() as connection:
        connection.execute(
            """INSERT INTO device_sessions
               (id, user_id, created_at, last_seen_at, expires_at)
               VALUES ('device', ?, ?, ?, ?)""",
            (target.id, now, now, "2027-01-01T00:00:00Z"),
        )
        connection.execute(
            """INSERT INTO web_sessions
               (hash, user_id, csrf_secret, created_at, expires_at)
               VALUES ('web', ?, 'csrf', ?, ?)""",
            (target.id, now, "2027-01-01T00:00:00Z"),
        )

    svc.suspend(owner, target.id)
    assert svc.get_user(target.id).status is UserStatus.SUSPENDED  # type: ignore[union-attr]
    with db.connect() as connection:
        assert connection.execute(
            "SELECT revoked_reason FROM device_sessions WHERE id = 'device'"
        ).fetchone()[0] == "user_suspended"
        assert connection.execute(
            "SELECT revoked_at FROM web_sessions WHERE hash = 'web'"
        ).fetchone()[0] is not None
        assert revoke_user_sessions(connection, target.id, "again", now) == 0

    svc.reactivate(owner, target.id)
    assert svc.get_user(target.id).status is UserStatus.ACTIVE  # type: ignore[union-attr]
    with pytest.raises(AccountsError) as active:
        svc.reactivate(owner, target.id)
    assert error_code(active) == "conflict"


def test_sign_out_everywhere_is_transactional_and_attributes_the_admin(
    svc: AccountService,
    db: Database,
    clock: FakeClock,
) -> None:
    admin = insert_user(db, clock, "admin", role=Role.ADMIN)
    target = insert_user(db, clock, "target")
    now = format_utc(clock.now())
    with db.connect() as connection:
        connection.execute(
            """INSERT INTO device_sessions
               (id, user_id, created_at, last_seen_at, expires_at)
               VALUES ('device', ?, ?, ?, ?)""",
            (target.id, now, now, "2027-01-01T00:00:00Z"),
        )
        connection.execute(
            """INSERT INTO web_sessions
               (hash, user_id, csrf_secret, created_at, expires_at)
               VALUES ('web', ?, 'csrf', ?, ?)""",
            (target.id, now, "2027-01-01T00:00:00Z"),
        )

    assert svc.sign_out_everywhere(admin, target.id) == 2

    with db.connect() as connection:
        device = connection.execute(
            "SELECT revoked_at, revoked_reason FROM device_sessions WHERE id = 'device'"
        ).fetchone()
        web = connection.execute(
            "SELECT revoked_at FROM web_sessions WHERE hash = 'web'"
        ).fetchone()
    assert device[0] is not None and device[1] == "signed_out_by_admin"
    assert web[0] is not None
    event = svc._audit.page(before_seq=None)[0]
    assert event.action == "device.revoked"
    assert event.actor_user_id == admin.id
    assert event.target_type == "user" and event.target_id == target.id
    assert event.details == {"reason": "signed_out_by_admin", "count": 2}


def test_delete_marks_pending_request_rejected(
    db: Database,
    audit: AuditLog,
    clock: FakeClock,
    settings: Settings,
) -> None:
    owner = insert_user(db, clock, "owner", role=Role.OWNER)
    service = AccountService(db, audit, clock, replace(settings, join_mode="approval"))
    pending = resolve(service, db, identity("pending-delete"))
    assert pending.user is not None

    service.delete(owner, pending.user.id)

    with db.connect() as connection:
        request = connection.execute(
            "SELECT status, decided_by, decided_at FROM enrolment_requests WHERE user_id = ?",
            (pending.user.id,),
        ).fetchone()
    assert request[0] == "rejected" and request[1] == owner.id and request[2] is not None


def test_role_quota_and_target_validation(
    svc: AccountService,
    db: Database,
    clock: FakeClock,
) -> None:
    owner = insert_user(db, clock, "owner", role=Role.OWNER)
    admin = insert_user(db, clock, "admin", role=Role.ADMIN)
    member = insert_user(db, clock, "member")

    svc.set_quota(admin, member.id, 0)
    assert svc.get_user(member.id).quota_bytes == 0  # type: ignore[union-attr]
    with pytest.raises(ValueError, match="quota"):
        svc.set_quota(owner, member.id, -1)
    with pytest.raises(ValueError, match="role"):
        svc.set_role(owner, member.id, Role.OWNER)
    with pytest.raises(AccountsError) as missing:
        svc.set_quota(owner, "missing", 1)
    assert error_code(missing) == "not_found"


def test_create_and_revoke_invite_permissions_and_conflicts(
    svc: AccountService,
    db: Database,
    clock: FakeClock,
) -> None:
    owner = insert_user(db, clock, "owner", role=Role.OWNER)
    member = insert_user(db, clock, "member")

    with pytest.raises(AccountsError) as forbidden:
        svc.create_invite(member)
    assert error_code(forbidden) == "forbidden"

    invite_id, plaintext = svc.create_invite(owner)
    assert plaintext.startswith(f"kin_{invite_id}_")
    svc.revoke_invite(owner, invite_id)
    with pytest.raises(AccountsError) as repeated:
        svc.revoke_invite(owner, invite_id)
    assert error_code(repeated) == "conflict"

    used_id, _ = svc.create_invite(owner)
    target = insert_user(db, clock, "invite-user")
    with db.connect() as connection:
        connection.execute(
            "UPDATE invites SET used_by = ?, used_at = ? WHERE id = ?",
            (target.id, format_utc(clock.now()), used_id),
        )
    with pytest.raises(AccountsError) as used:
        svc.revoke_invite(owner, used_id)
    assert error_code(used) == "conflict"


def test_list_users_and_pending_are_stable(svc: AccountService, db: Database, clock: FakeClock) -> None:
    insert_user(db, clock, "z-user", display_name="Zulu")
    pending = insert_user(db, clock, "a-user", display_name="Alpha", status=UserStatus.PENDING)

    assert [user.display_name for user in svc.list_users()] == ["Alpha", "Zulu"]
    assert svc.list_pending() == [pending]
    assert svc.get_user("missing") is None


def test_every_mutation_is_audited(
    db: Database,
    audit: AuditLog,
    clock: FakeClock,
    settings: Settings,
) -> None:
    service = AccountService(db, audit, clock, settings)
    owner = service.create_owner("owner@example.com", "Owner")
    member = resolve(service, db, identity("member", email="member@example.com")).user
    assert member is not None
    secondary = identity("secondary", provider="oidc:work", trusted=False)
    resolve(service, db, secondary, link_user_id=member.id)
    invite_id, _ = service.create_invite(owner)
    service.revoke_invite(owner, invite_id)
    service.set_quota(owner, member.id, 8192)
    service.set_role(owner, member.id, Role.ADMIN)
    service.set_role(owner, member.id, Role.MEMBER)
    service.suspend(owner, member.id)
    service.reactivate(owner, member.id)
    service.delete(owner, member.id)
    approval_service = AccountService(
        db,
        audit,
        clock,
        replace(settings, join_mode="approval"),
    )
    approved = resolve(
        approval_service,
        db,
        identity("approval-audit", email="approval-audit@example.com"),
    ).user
    rejected = resolve(
        approval_service,
        db,
        identity("rejection-audit", email="rejection-audit@example.com"),
    ).user
    assert approved is not None and rejected is not None
    approval_service.approve(owner, approved.id)
    approval_service.reject(owner, rejected.id)

    with db.connect() as connection:
        actions = {
            row[0] for row in connection.execute("SELECT action FROM audit_events")
        }
    assert {
        "owner.created",
        "auth.sign_in",
        "identity.linked",
        "invite.created",
        "invite.revoked",
        "user.quota_changed",
        "user.role_changed",
        "user.suspended",
        "user.reactivated",
        "user.deleted",
        "enrolment.requested",
        "enrolment.approved",
        "enrolment.rejected",
    } <= actions


def test_failed_mutation_leaves_no_audit_row(
    svc: AccountService,
    db: Database,
    clock: FakeClock,
) -> None:
    admin = insert_user(db, clock, "admin", role=Role.ADMIN)
    owner = insert_user(db, clock, "owner", role=Role.OWNER)
    before = len(svc._audit.page(before_seq=None))

    with pytest.raises(AccountsError):
        svc.suspend(admin, owner.id)

    assert len(svc._audit.page(before_seq=None)) == before


def test_failure_after_mutation_write_rolls_back_state_and_audit(
    svc: AccountService,
    db: Database,
    clock: FakeClock,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    owner = insert_user(db, clock, "owner", role=Role.OWNER)
    member = insert_user(db, clock, "member")
    real_record = svc._audit.record

    def fail_after_audit_write(*args, **kwargs) -> None:
        real_record(*args, **kwargs)
        connection = args[0]
        assert connection.execute(
            """SELECT count(*) FROM audit_events
               WHERE action = 'user.suspended' AND target_id = ?""",
            (member.id,),
        ).fetchone()[0] == 1
        raise RuntimeError("injected audit failure")

    monkeypatch.setattr(svc._audit, "record", fail_after_audit_write)

    with pytest.raises(RuntimeError, match="injected audit failure"):
        svc.suspend(owner, member.id)

    assert svc.get_user(member.id).status is UserStatus.ACTIVE  # type: ignore[union-attr]
    with db.connect() as connection:
        assert connection.execute(
            "SELECT count(*) FROM audit_events WHERE target_id = ?",
            (member.id,),
        ).fetchone()[0] == 0


def test_cli_create_owner_migrates_fresh_database_and_reports_errors(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    data_dir = tmp_path / "fresh-data"
    monkeypatch.setenv("KAPI_DATA_DIR", str(data_dir))

    assert cli.main(
        ["admin", "create-owner", "--email", " Owner@Example.COM ", "--name", "Owner"]
    ) == 0
    first = capsys.readouterr()
    owner_id = first.out.strip()
    assert len(owner_id) == 32 and first.err == ""

    database = Database(data_dir / "akashic.db")
    with database.connect() as connection:
        owner = connection.execute(
            "SELECT id, email, role FROM users WHERE role = 'owner'"
        ).fetchone()
    assert tuple(owner) == (owner_id, "owner@example.com", "owner")

    assert cli.main(
        ["admin", "create-owner", "--email", "other@example.com", "--name", "Other"]
    ) != 0
    assert "owner already exists" in capsys.readouterr().err.lower()

    second_dir = tmp_path / "invalid-data"
    monkeypatch.setenv("KAPI_DATA_DIR", str(second_dir))
    assert cli.main(
        ["admin", "create-owner", "--email", "invalid address", "--name", "Bad"]
    ) != 0
    assert "invalid email" in capsys.readouterr().err.lower()
    assert (second_dir / "akashic.db").exists()
