from __future__ import annotations

import json
from contextlib import contextmanager
from datetime import timedelta

import pytest

import knowledge_api.sync.shares as shares_module
from knowledge_api.accounts.models import UserStatus
from knowledge_api.audit import AuditLog
from knowledge_api.clock import format_utc
from knowledge_api.sync.blobs import LocalBlobStore
from knowledge_api.sync.feed_notify import FeedNotifier
from knowledge_api.sync.maintenance import run_maintenance
from knowledge_api.sync.models import TreeOp
from knowledge_api.sync.policy import NotVisible, VaultRole
from knowledge_api.sync.roots import RootService
from knowledge_api.sync.shares import INVITATION_TTL, ShareService
from knowledge_api.sync.sync_client import SyncUnavailable
from knowledge_api.sync.tree import TreeService
from tests.conftest import make_share
from tests.test_accounts import identity, insert_identity, insert_user
from tests.test_api_sync import FakeSyncClient

OWNER = "01" * 16
FRIEND = "02" * 16
OTHER = "03" * 16
VAULT = "10" * 16
SESSION = "20" * 16


@pytest.fixture
def sharing(database, clock):
    for user_id, name in [(OWNER, "Owner"), (FRIEND, "Friend"), (OTHER, "Other")]:
        insert_user(database, clock, user_id, email=f"{name.lower()}@example.com", display_name=name)
    tree = TreeService(database, AuditLog(database, clock), clock, FeedNotifier())
    tree.create_vault(OWNER, SESSION, VAULT, "Personal")
    return ShareService(database, AuditLog(database, clock), clock, sync_client=FakeSyncClient())


def invite(sharing, email="friend@example.com", role="editor"):
    sharing.invite(OWNER, SESSION, VAULT, email, role)


def waiting_id(database):
    with database.connect() as conn:
        return conn.execute("SELECT id FROM vault_shares WHERE status = 'waiting'").fetchone()[0]


def test_invitation_visible_only_to_matching_primary_email(sharing, database, clock):
    insert_identity(database, clock, OTHER, identity("secondary", email="friend@example.com"))
    invite(sharing, " Friend@EXAMPLE.com ")
    invitation_id = waiting_id(database)
    assert sharing.my_invitations(OTHER) == []
    for method in (sharing.accept, sharing.decline):
        with pytest.raises(NotVisible):
            method(OTHER, SESSION, invitation_id)
    invitation, = sharing.my_invitations(FRIEND)
    assert (invitation.id, invitation.from_name, invitation.vault_name) == (invitation_id, "Owner", "Personal")
    assert sharing.accept(FRIEND, SESSION, invitation_id).role == VaultRole.EDITOR


def test_invitation_waits_for_a_later_account_and_appears_only_once_it_is_active(sharing, database, clock):
    invite(sharing, "later@example.com")
    invitation_id = waiting_id(database)
    later = "04" * 16
    assert sharing.my_invitations(later) == []
    insert_user(database, clock, later, email="later@example.com", status=UserStatus.PENDING)
    for status in ("pending", "suspended", "deleted"):
        with database.connect() as conn:
            conn.execute("UPDATE users SET status = ? WHERE id = ?", (status, later))
        assert sharing.my_invitations(later) == []
        for method in (sharing.accept, sharing.decline):
            with pytest.raises(NotVisible):
                method(later, SESSION, invitation_id)
    with database.connect() as conn:
        conn.execute("UPDATE users SET status = 'active' WHERE id = ?", (later,))
    assert [i.id for i in sharing.my_invitations(later)] == [invitation_id]
    sharing.accept(later, SESSION, invitation_id)


def test_invitation_expires_after_30_days(sharing, database, clock, tmp_path):
    assert INVITATION_TTL == timedelta(days=30)
    invite(sharing)
    invitation_id = waiting_id(database)
    clock.advance(30 * 86400 - 1)
    assert len(sharing.my_invitations(FRIEND)) == 1
    clock.advance(1)
    assert sharing.my_invitations(FRIEND) == []
    assert sharing.people(OWNER, VAULT).invitations == []
    for method in (sharing.accept, sharing.decline):
        with pytest.raises(NotVisible):
            method(FRIEND, SESSION, invitation_id)
    report = run_maintenance(database, LocalBlobStore(tmp_path / "blobs"), clock)
    assert report.invitations_expired == 1
    assert sharing.expire(clock.now()) == 0
    with database.connect() as conn:
        assert conn.execute("SELECT status FROM vault_shares").fetchone()[0] == "expired"
        assert conn.execute("SELECT count(*) FROM audit_events WHERE action = 'share.expired'").fetchone()[0] == 1


@pytest.mark.parametrize("answer", ["accept", "decline"])
def test_trashed_root_hides_and_refuses_invitation_until_restore(
    sharing,
    database,
    clock,
    answer,
):
    invite(sharing)
    invitation_id = waiting_id(database)
    roots = RootService(database, clock)

    roots.trash_root(OWNER, SESSION, VAULT)
    assert sharing.my_invitations(FRIEND) == []
    with pytest.raises(NotVisible):
        getattr(sharing, answer)(FRIEND, SESSION, invitation_id)
    with database.connect() as conn:
        assert conn.execute(
            "SELECT status FROM vault_shares WHERE id = ?", (invitation_id,)
        ).fetchone()[0] == "waiting"

    roots.restore_root(OWNER, SESSION, VAULT)
    assert [item.id for item in sharing.my_invitations(FRIEND)] == [
        invitation_id
    ]
    getattr(sharing, answer)(FRIEND, SESSION, invitation_id)


@pytest.mark.parametrize("seconds_after_expiry", [-1, 0, 1])
def test_reinvite_before_maintenance_replaces_only_expired_invitation(
    sharing, database, clock, tmp_path, seconds_after_expiry,
):
    invite(sharing)
    old_id = waiting_id(database)
    # Leave another expired invitation for maintenance to verify equivalent auditing.
    invite(sharing, "other@example.com")
    other_id = sharing.my_invitations(OTHER)[0].id
    clock.advance(30 * 86400 + seconds_after_expiry)
    now = format_utc(clock.now())
    invite(sharing, " Friend@EXAMPLE.com ", role="viewer")
    invitation, = sharing.my_invitations(FRIEND)
    expired = seconds_after_expiry >= 0
    assert (invitation.id != old_id) == expired
    assert invitation.role == ("viewer" if expired else "editor")
    with database.connect() as conn:
        old = conn.execute("SELECT * FROM vault_shares WHERE id = ?", (old_id,)).fetchone()
        current = conn.execute("SELECT * FROM vault_shares WHERE id = ?", (invitation.id,)).fetchone()
        events = conn.execute("SELECT * FROM audit_events WHERE action = 'share.expired'").fetchall()
    assert old["status"] == ("expired" if expired else "waiting")
    assert len(events) == int(expired)
    if expired:
        assert old["updated_at"] == now
        assert current["created_at"] == current["updated_at"] == now
        assert current["expires_at"] == format_utc(clock.now() + INVITATION_TTL)
        event, = events
        assert (event["at"], event["actor_user_id"], event["device_session_id"]) == (now, None, None)
        assert (event["target_type"], event["target_id"]) == ("share", old_id)
        assert json.loads(event["details_json"]) == {"vault_id": VAULT, "role": "editor"}
        for method in (sharing.accept, sharing.decline):
            with pytest.raises(NotVisible):
                method(FRIEND, SESSION, old_id)
    assert sharing.accept(FRIEND, SESSION, invitation.id).role == invitation.role
    report = run_maintenance(database, LocalBlobStore(tmp_path / "blobs"), clock)
    assert report.invitations_expired == int(expired)
    assert sharing.expire(clock.now()) == 0
    with database.connect() as conn:
        events = conn.execute("SELECT * FROM audit_events WHERE action = 'share.expired'").fetchall()
    assert len(events) == 2 * int(expired)
    if expired:
        assert {event["target_id"] for event in events} == {old_id, other_id}
        inline_event, maintenance_event = [
            {key: value for key, value in dict(event).items() if key not in {"seq", "target_id"}}
            for event in events
        ]
        assert inline_event == maintenance_event


def test_decline_shows_declined_to_sharer_only(sharing, database):
    invite(sharing)
    invitation_id = waiting_id(database)
    sharing.decline(FRIEND, SESSION, invitation_id)
    assert sharing.my_invitations(FRIEND) == []
    assert sharing.people(OWNER, VAULT).invitations[0].status == "declined"
    with pytest.raises(NotVisible):
        sharing.accept(FRIEND, SESSION, invitation_id)
    with pytest.raises(NotVisible):
        sharing.people(FRIEND, VAULT)


def test_reinvite_after_decline_creates_a_new_waiting_invitation(sharing, database):
    invite(sharing)
    old_id = waiting_id(database)
    sharing.decline(FRIEND, SESSION, old_id)
    invite(sharing, role="viewer")
    new_id = waiting_id(database)
    assert old_id != new_id
    invite(sharing, role="manager")
    invitation, = sharing.my_invitations(FRIEND)
    assert (invitation.id, invitation.role) == (new_id, "viewer")


def test_manager_can_grant_manager_and_remove_other_managers(sharing, database):
    invite(sharing, role="manager")
    sharing.accept(FRIEND, SESSION, waiting_id(database))
    sharing.invite(FRIEND, SESSION, VAULT, "other@example.com", "manager")
    sharing.accept(OTHER, SESSION, waiting_id(database))
    assert sharing.set_role(FRIEND, SESSION, VAULT, OTHER, "editor").role == "editor"
    assert sharing.set_role(FRIEND, SESSION, VAULT, OTHER, "manager").role == "manager"
    sharing.remove(FRIEND, SESSION, VAULT, OTHER)
    with pytest.raises(NotVisible):
        sharing.people(OTHER, VAULT)


@pytest.mark.parametrize("actor", [OWNER, FRIEND])
@pytest.mark.parametrize("operation", ["set_role", "remove"])
def test_nobody_changes_or_removes_the_owner(sharing, database, actor, operation):
    make_share(database, VAULT, FRIEND, "manager")
    # Even a redundant active owner row must not bypass owner protection.
    make_share(database, VAULT, OWNER, "manager")
    args = (actor, SESSION, VAULT, OWNER)
    with pytest.raises(NotVisible):
        getattr(sharing, operation)(*args, *(["viewer"] if operation == "set_role" else []))
    with pytest.raises(NotVisible):
        sharing.leave(OWNER, SESSION, VAULT)


@pytest.mark.parametrize("role", ["editor", "viewer"])
def test_editor_and_viewer_cannot_share(sharing, database, role):
    make_share(database, VAULT, FRIEND, role)
    make_share(database, VAULT, OTHER, "viewer")
    invite(sharing, "waiting@example.com")
    for method, args in [
        (sharing.invite, ("new@example.com", "viewer")),
        (sharing.withdraw, (waiting_id(database),)),
        (sharing.set_role, (OTHER, "editor")),
        (sharing.remove, (OTHER,)),
    ]:
        with pytest.raises(NotVisible):
            method(FRIEND, SESSION, VAULT, *args)


@pytest.mark.parametrize("role", ["manager", "editor", "viewer"])
def test_people_shows_emails_and_invitations_to_owner_and_managers_only(sharing, database, role):
    make_share(database, VAULT, FRIEND, role)
    invite(sharing, "waiting@example.com")
    for actor in (OWNER, FRIEND):
        view = sharing.people(actor, VAULT)
        assert {(p.display_name, p.role) for p in view.people} == {("Owner", "owner"), ("Friend", role)}
        privileged = actor == OWNER or role == "manager"
        assert all((p.email is not None) == privileged for p in view.people)
        assert (view.invitations is not None) == privileged
        if privileged:
            assert view.invitations[0].email == "waiting@example.com"


def test_people_lists_only_active_grantees_with_active_accounts(sharing, database, clock):
    for number, status in enumerate(("pending", "suspended", "deleted", "active"), start=5):
        user_id = f"{number:032x}"
        insert_user(database, clock, user_id, status=UserStatus(status), email=f"{number}@example.com")
        make_share(database, VAULT, user_id, "viewer")
    for number, status in enumerate(("waiting", "declined", "withdrawn", "expired", "removed", "left"), start=10):
        user_id = f"{number:032x}"
        insert_user(database, clock, user_id, email=f"{number}@example.com")
        make_share(database, VAULT, user_id, "editor", status)
    assert {p.user_id for p in sharing.people(OWNER, VAULT).people} == {OWNER, f"{8:032x}"}


@pytest.mark.parametrize("direct_role, expected_role, inherited", [
    (None, "editor", True), ("viewer", "editor", True),
    ("editor", "editor", True), ("manager", "manager", False),
])
def test_people_uses_effective_role_without_duplicates(sharing, database, clock, direct_role, expected_role, inherited):
    nested = "11" * 16
    RootService(database, clock).create_root(OWNER, SESSION, root_id=nested, name="Nested", kind="folder")
    with database.connect() as conn:
        conn.execute("UPDATE vaults SET parent_root_id = ? WHERE id = ?", (VAULT, nested))
    make_share(database, VAULT, FRIEND, "editor")
    if direct_role is not None:
        make_share(database, nested, FRIEND, direct_role)
    people = sharing.people(OWNER, nested).people
    assert len(people) == 2
    member, = [p for p in people if p.user_id == FRIEND]
    assert (member.role, member.inherited) == (expected_role, inherited)
    owner, = [p for p in people if p.user_id == OWNER]
    assert owner.role == "owner" and owner.inherited is False


@pytest.fixture
def shared_note(sharing, database, clock):
    share = make_share(database, VAULT, FRIEND, "editor")
    audit = AuditLog(database, clock)
    tree = TreeService(database, audit, clock, FeedNotifier())
    note = "32" * 16
    result, = tree.apply_ops(OWNER, SESSION, VAULT, [TreeOp("31" * 16, "create", note, name="Note.md", kind="note")])
    assert result.status == "ok"
    return share, note


def test_leave_with_notes_requires_a_sync_client(shared_note, database, clock):
    share, note = shared_note
    service = ShareService(database, AuditLog(database, clock), clock)
    with database.connect() as conn:
        assert service._leave_scope(conn, FRIEND, VAULT) == (share, (VAULT,), (note,))
    with pytest.raises(SyncUnavailable):
        service.leave(FRIEND, SESSION, VAULT)
    with database.connect() as conn:
        assert conn.execute("SELECT status FROM vault_shares").fetchone()[0] == "active"


def test_leave_limits_the_final_writer_wait_to_the_remaining_deadline(shared_note, database, clock, monkeypatch):
    _, note = shared_note
    elapsed = 0.0
    monkeypatch.setattr(shares_module, "monotonic", lambda: elapsed)
    with database.connect() as writer:
        def race(ids, timeout):
            nonlocal elapsed
            assert ids == (note,)
            writer.execute("BEGIN IMMEDIATE")
            elapsed = 2.99

        sync = FakeSyncClient(on_flush_dirty=race)
        with pytest.raises(SyncUnavailable):
            ShareService(database, AuditLog(database, clock), clock, sync_client=sync).leave(FRIEND, SESSION, VAULT)
        assert writer.execute("SELECT status FROM vault_shares").fetchone()[0] == "active"


def test_role_change_remove_and_leave_queue_user_root_kick(sharing, database):
    make_share(database, VAULT, FRIEND, "viewer")
    sharing.set_role(OWNER, SESSION, VAULT, FRIEND, "editor")
    sharing.set_role(OWNER, SESSION, VAULT, FRIEND, "viewer")
    sharing.set_role(OWNER, SESSION, VAULT, FRIEND, "viewer")  # no change
    sharing.remove(OWNER, SESSION, VAULT, FRIEND)
    invite(sharing)
    sharing.accept(FRIEND, SESSION, waiting_id(database))
    sharing.leave(FRIEND, SESSION, VAULT)
    invite(sharing)
    sharing.withdraw(OWNER, SESSION, VAULT, waiting_id(database))
    with database.connect() as conn:
        kicks = conn.execute("SELECT kind, target_id, created_at, next_attempt_at FROM kick_outbox").fetchall()
    assert len(kicks) == 4
    assert all((r[0], r[1]) == ("user_root", f"{FRIEND}:{VAULT}") and r[2] == r[3] for r in kicks)


def test_withdraw_only_waiting_and_scoped_to_vault(sharing, database, clock):
    invite(sharing)
    invitation_id = waiting_id(database)
    tree = TreeService(database, AuditLog(database, clock), clock, FeedNotifier())
    tree.create_vault(OWNER, SESSION, "11" * 16, "Second")
    with pytest.raises(NotVisible):
        sharing.withdraw(OWNER, SESSION, "11" * 16, invitation_id)
    sharing.withdraw(OWNER, SESSION, VAULT, invitation_id)
    assert sharing.my_invitations(FRIEND) == []
    with pytest.raises(NotVisible):
        sharing.accept(FRIEND, SESSION, invitation_id)
    invite(sharing)
    invitation_id = waiting_id(database)
    sharing.accept(FRIEND, SESSION, invitation_id)
    with pytest.raises(NotVisible):
        sharing.withdraw(OWNER, SESSION, VAULT, invitation_id)


def test_share_audit_events_carry_no_email(sharing, database, clock):
    invite(sharing)
    sharing.accept(FRIEND, SESSION, waiting_id(database))
    sharing.set_role(OWNER, SESSION, VAULT, FRIEND, "viewer")
    sharing.remove(OWNER, SESSION, VAULT, FRIEND)
    invite(sharing)
    sharing.accept(FRIEND, SESSION, waiting_id(database))
    sharing.leave(FRIEND, SESSION, VAULT)
    invite(sharing)
    sharing.decline(FRIEND, SESSION, waiting_id(database))
    invite(sharing)
    sharing.withdraw(OWNER, SESSION, VAULT, waiting_id(database))
    invite(sharing)
    clock.advance(30 * 86400)
    sharing.expire(clock.now())
    with database.connect() as conn:
        events = conn.execute("SELECT * FROM audit_events WHERE action LIKE 'share.%'").fetchall()
    assert {r["action"] for r in events} == {f"share.{a}" for a in (
        "invited", "accepted", "declined", "withdrawn", "expired", "role_changed", "removed", "left"
    )}
    for row in events:
        assert row["target_type"] in {"vault", "share"}
        assert row["target_id"]
        assert "@" not in json.dumps(dict(row))
        assert row["device_session_id"] == (None if row["action"] == "share.expired" else SESSION)
        assert all(key.endswith("id") or "role" in key for key in json.loads(row["details_json"]))


@pytest.mark.parametrize("operation", ["invite", "reinvite", "accept", "decline", "withdraw", "set_role", "remove", "leave", "expire"])
def test_change_audit_and_kick_are_atomic(sharing, database, clock, monkeypatch, operation):
    invite(sharing)
    invitation_id = waiting_id(database)
    if operation in {"set_role", "remove", "leave"}:
        sharing.accept(FRIEND, SESSION, invitation_id)
    if operation in {"expire", "reinvite"}:
        clock.advance(30 * 86400)
    def snapshot():
        with database.connect() as conn:
            return [list(map(tuple, conn.execute(f"SELECT * FROM {table}"))) for table in ("vault_shares", "audit_events", "kick_outbox")]
    before = snapshot()
    real_record = sharing._audit.record
    def fail_after_record(*args, **kwargs):
        real_record(*args, **kwargs)
        raise RuntimeError("injected audit failure")
    monkeypatch.setattr(sharing._audit, "record", fail_after_record)
    args = {
        "invite": (OWNER, SESSION, VAULT, "new@example.com", "viewer"),
        "reinvite": (OWNER, SESSION, VAULT, "friend@example.com", "viewer"),
        "accept": (FRIEND, SESSION, invitation_id),
        "decline": (FRIEND, SESSION, invitation_id),
        "withdraw": (OWNER, SESSION, VAULT, invitation_id),
        "set_role": (OWNER, SESSION, VAULT, FRIEND, "viewer"),
        "remove": (OWNER, SESSION, VAULT, FRIEND),
        "leave": (FRIEND, SESSION, VAULT),
        "expire": (clock.now(),),
    }[operation]
    with pytest.raises(RuntimeError, match="injected audit failure"):
        getattr(sharing, "invite" if operation == "reinvite" else operation)(*args)
    assert snapshot() == before


def test_invite_runs_same_queries_for_every_recipient(sharing, database, clock, monkeypatch):
    invite(sharing, "expired@example.com")
    clock.advance(30 * 86400 + 1)
    invite(sharing, "waiting@example.com")
    insert_user(database, clock, "04" * 16, email="pending@example.com", status=UserStatus.PENDING)
    insert_user(database, clock, "05" * 16, email="suspended@example.com", status=UserStatus.SUSPENDED)
    make_share(database, VAULT, OTHER, "viewer")
    real_connect = database.connect
    queries = []
    class RecordingConnection:
        def __init__(self, conn):
            self.conn = conn
        def execute(self, sql, parameters=()):
            queries.append(sql)
            return self.conn.execute(sql, parameters)
    @contextmanager
    def connect():
        with real_connect() as conn:
            yield RecordingConnection(conn)
    monkeypatch.setattr(database, "connect", connect)
    captured = []
    for email in ("unknown@example.com", "pending@example.com", "suspended@example.com", "friend@example.com",
                  "other@example.com", "owner@example.com", "waiting@example.com", "expired@example.com"):
        queries.clear()
        assert sharing.invite(OWNER, SESSION, VAULT, email, "editor") is None
        captured.append(list(queries))
    assert all(sql == captured[0] for sql in captured)
    with real_connect() as conn:
        assert conn.execute("SELECT count(*) FROM vault_shares WHERE status = 'waiting'").fetchone()[0] == 6
        assert conn.execute("SELECT count(*) FROM vault_shares WHERE status = 'expired'").fetchone()[0] == 1
        assert conn.execute("SELECT role FROM vault_shares WHERE user_id = ?", (OTHER,)).fetchone()[0] == "viewer"


def test_equal_queries_for_an_unknown_email_with_companions(
    sharing,
    database,
    clock,
    monkeypatch,
):
    companion = "12" * 16
    RootService(database, clock).create_root(
        OWNER,
        SESSION,
        root_id=companion,
        name="Image.png",
        kind="file",
    )
    real_connect = database.connect
    queries = []

    class RecordingConnection:
        def __init__(self, conn):
            self.conn = conn

        def execute(self, sql, parameters=()):
            queries.append(sql)
            return self.conn.execute(sql, parameters)

    @contextmanager
    def connect():
        with real_connect() as conn:
            yield RecordingConnection(conn)

    monkeypatch.setattr(database, "connect", connect)
    captured = []
    for email in ("unknown@example.com", "friend@example.com"):
        queries.clear()
        assert sharing.invite(
            OWNER,
            SESSION,
            VAULT,
            email,
            "editor",
            [companion],
        ) is None
        captured.append(list(queries))

    assert captured[0] == captured[1]
    with real_connect() as conn:
        assert conn.execute(
            "SELECT count(DISTINCT group_id) FROM vault_shares"
        ).fetchone()[0] == 2
        assert conn.execute(
            "SELECT lead_root_id FROM companions WHERE root_id = ?", (companion,)
        ).fetchone()[0] == VAULT
        assert conn.execute(
            """SELECT count(*) FROM companion_coverage AS c
               JOIN vault_shares AS s ON s.id = c.lead_share_id
               JOIN vault_shares AS m ON m.id = c.companion_share_id
               WHERE s.vault_id = ? AND s.status = 'waiting' AND m.vault_id = ?
                 AND m.status = 'waiting' AND m.email = s.email""",
            (VAULT, companion),
        ).fetchone()[0] == 2


@pytest.mark.parametrize("status", ["waiting", "declined", "withdrawn", "expired", "removed", "left"])
def test_shared_listing_excludes_inactive_shares(sharing, database, clock, status):
    make_share(database, VAULT, FRIEND, "viewer", status)
    tree = TreeService(database, AuditLog(database, clock), clock, FeedNotifier())
    assert tree.list_vaults(FRIEND, include_shared=True) == []


@pytest.mark.parametrize("status", ["pending", "suspended", "deleted"])
def test_shared_listing_excludes_inactive_accounts(sharing, database, clock, status):
    make_share(database, VAULT, FRIEND, "viewer")
    with database.connect() as conn:
        conn.execute("UPDATE users SET status = ? WHERE id = ?", (status, FRIEND))
    tree = TreeService(database, AuditLog(database, clock), clock, FeedNotifier())
    assert tree.list_vaults(FRIEND, include_shared=True) == []


def test_inviting_owner_is_a_noop(sharing, database):
    invite(sharing, "owner@example.com")
    assert sharing.my_invitations(OWNER) == []
    with database.connect() as conn:
        assert conn.execute("SELECT count(*) FROM vault_shares").fetchone()[0] == 0


def test_concurrent_accepts_grant_exactly_one_share(sharing, database):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Barrier

    invite(sharing)
    invitation_id = waiting_id(database)
    ready = Barrier(2)
    def accept():
        ready.wait(timeout=5)
        try:
            return sharing.accept(FRIEND, SESSION, invitation_id)
        except NotVisible:
            return None
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda _: accept(), range(2)))
    assert sum(v is not None for v in results) == 1
    with database.connect() as conn:
        assert conn.execute("SELECT count(*) FROM vault_shares WHERE status = 'active'").fetchone()[0] == 1
        assert conn.execute("SELECT count(*) FROM audit_events WHERE action = 'share.accepted'").fetchone()[0] == 1
