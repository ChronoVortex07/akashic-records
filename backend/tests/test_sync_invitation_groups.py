from __future__ import annotations

from dataclasses import dataclass

import pytest

from knowledge_api.audit import AuditLog
from knowledge_api.db import Database
from knowledge_api.sync.account_feed import AccountFeed, AccountFeedCoordinator
from knowledge_api.sync.policy import NotVisible, VaultRole, vault_role
from knowledge_api.sync.roots import RootService
from knowledge_api.sync.shares import ShareService
from tests.conftest import FakeClock, make_share
from tests.test_account_feed import CommitCheckingNotifier
from tests.test_accounts import insert_user
from tests.test_api_shares import share_api
from tests.test_api_v2 import _auth, _error


OWNER, OTHER_OWNER = (value * 16 for value in ("01", "02"))
ANA, BEN, EDITOR, VIEWER, INHERITED = (
    value * 16 for value in ("03", "04", "05", "06", "07")
)
OUTER, LEAD, IMAGE, ATTACHMENT, FOREIGN = (
    value * 16 for value in ("10", "11", "12", "13", "14")
)
SESSION = "20" * 16


@dataclass
class InvitationGroupCase:
    database: Database
    clock: FakeClock
    feed: AccountFeed
    notifier: CommitCheckingNotifier
    roots: RootService
    shares: ShareService

    def invite(
        self,
        recipient: str = "ana@example.com",
        with_roots=(IMAGE, ATTACHMENT),
    ) -> None:
        self.shares.invite(
            OWNER,
            SESSION,
            LEAD,
            recipient,
            "editor",
            with_roots,
        )

    def rows(self, sql: str, parameters=()) -> list[tuple]:
        with self.database.connect() as conn:
            return [tuple(row) for row in conn.execute(sql, parameters)]


@pytest.fixture
def invitation_group_case(database, clock) -> InvitationGroupCase:
    for user_id, name in (
        (OWNER, "Owner"),
        (OTHER_OWNER, "Other owner"),
        (ANA, "Ana"),
        (BEN, "Ben"),
        (EDITOR, "Editor"),
        (VIEWER, "Viewer"),
        (INHERITED, "Inherited"),
    ):
        insert_user(
            database,
            clock,
            user_id,
            email=f"{name.lower().replace(' ', '-')}@example.com",
            display_name=name,
        )

    feed = AccountFeed(database, clock)
    notifier = CommitCheckingNotifier(database)
    account_events = AccountFeedCoordinator(feed, notifier)
    roots = RootService(database, clock, account_events)
    shares = ShareService(database, AuditLog(database, clock), clock, account_events)
    for root_id, name, kind, owner_id in (
        (OUTER, "Projects", "folder", OWNER),
        (LEAD, "Note.md", "file", OWNER),
        (IMAGE, "Image.png", "file", OWNER),
        (ATTACHMENT, "Brief.pdf", "file", OWNER),
        (FOREIGN, "Foreign.png", "file", OTHER_OWNER),
    ):
        roots.create_root(owner_id, SESSION, root_id=root_id, name=name, kind=kind)
    with database.connect() as conn:
        conn.execute(
            "UPDATE vaults SET parent_root_id = ? WHERE id = ?",
            (OUTER, LEAD),
        )
        conn.execute("DELETE FROM account_feed_events")
        conn.execute("DELETE FROM account_feed_state")
    notifier.account.clear()
    return InvitationGroupCase(database, clock, feed, notifier, roots, shares)


def test_group_invitation_shows_once_with_companions(invitation_group_case):
    case = invitation_group_case
    case.invite()

    invitation, = case.shares.my_invitations(ANA)
    assert (
        invitation.vault_id,
        invitation.vault_name,
        invitation.from_name,
        invitation.role,
    ) == (LEAD, "Note.md", "Owner", VaultRole.EDITOR)
    assert [
        (item.root_id, item.name, item.kind) for item in invitation.companions
    ] == [
        (IMAGE, "Image.png", "file"),
        (ATTACHMENT, "Brief.pdf", "file"),
    ]
    rows = case.rows(
        "SELECT vault_id, group_id FROM vault_shares ORDER BY vault_id"
    )
    assert [root_id for root_id, _ in rows] == [LEAD, IMAGE, ATTACHMENT]
    assert len({group_id for _, group_id in rows}) == 1
    assert rows[0][1] is not None
    assert case.rows(
        "SELECT root_id, lead_root_id FROM companions ORDER BY root_id"
    ) == [(IMAGE, LEAD), (ATTACHMENT, LEAD)]


def test_accept_answers_the_group_atomically(invitation_group_case, monkeypatch):
    case = invitation_group_case
    case.invite()
    invitation, = case.shares.my_invitations(ANA)
    real_audit_change = case.shares._audit_change
    calls = 0

    def fail_on_second(*args, **kwargs):
        nonlocal calls
        calls += 1
        real_audit_change(*args, **kwargs)
        if calls == 2:
            raise RuntimeError("injected group answer failure")

    monkeypatch.setattr(case.shares, "_audit_change", fail_on_second)
    with pytest.raises(RuntimeError, match="injected group answer failure"):
        case.shares.accept(ANA, SESSION, invitation.id)
    assert case.rows(
        "SELECT vault_id, status, user_id FROM vault_shares ORDER BY vault_id"
    ) == [
        (LEAD, "waiting", None),
        (IMAGE, "waiting", None),
        (ATTACHMENT, "waiting", None),
    ]
    assert case.rows("SELECT * FROM account_feed_events") == []
    assert case.notifier.account == []

    monkeypatch.setattr(case.shares, "_audit_change", real_audit_change)
    accepted = case.shares.accept(ANA, SESSION, invitation.id)
    assert (accepted.id, accepted.role) == (LEAD, VaultRole.EDITOR)
    assert case.rows(
        "SELECT vault_id, status, user_id FROM vault_shares ORDER BY vault_id"
    ) == [
        (LEAD, "active", ANA),
        (IMAGE, "active", ANA),
        (ATTACHMENT, "active", ANA),
    ]
    assert case.rows(
        "SELECT root_id, kind FROM account_feed_events WHERE user_id = ? ORDER BY root_id",
        (ANA,),
    ) == [
        (LEAD, "root.added"),
        (IMAGE, "root.added"),
        (ATTACHMENT, "root.added"),
    ]
    roots = {root.id: root for root in case.roots.list_roots(ANA, 7)}
    assert roots[IMAGE].lead_root_id == LEAD
    assert roots[ATTACHMENT].lead_root_id == LEAD
    assert roots[IMAGE].parent is None


def test_decline_answers_the_group(invitation_group_case):
    case = invitation_group_case
    case.invite(recipient="ben@example.com")
    invitation, = case.shares.my_invitations(BEN)

    case.shares.decline(BEN, SESSION, invitation.id)

    assert case.shares.my_invitations(BEN) == []
    assert case.rows(
        "SELECT vault_id, status, user_id FROM vault_shares ORDER BY vault_id"
    ) == [
        (LEAD, "declined", BEN),
        (IMAGE, "declined", BEN),
        (ATTACHMENT, "declined", BEN),
    ]
    with case.database.connect() as conn:
        assert all(vault_role(conn, BEN, root_id) is None for root_id in (LEAD, IMAGE, ATTACHMENT))


def test_companion_must_share_the_owner(invitation_group_case):
    case = invitation_group_case
    make_share(case.database, FOREIGN, OWNER, "manager")

    def snapshot():
        return {
            table: case.rows(f"SELECT * FROM {table} ORDER BY rowid")
            for table in (
                "vault_shares",
                "companions",
                "audit_events",
                "account_feed_events",
                "account_feed_state",
            )
        }

    before = snapshot()
    with pytest.raises(NotVisible):
        case.shares.invite(
            OWNER,
            SESSION,
            LEAD,
            "ana@example.com",
            "viewer",
            [IMAGE, FOREIGN],
        )
    assert snapshot() == before


def test_companion_must_be_a_file_root(invitation_group_case):
    case = invitation_group_case
    before = {
        table: case.rows(f"SELECT * FROM {table} ORDER BY rowid")
        for table in ("vault_shares", "companions", "audit_events")
    }

    with pytest.raises(NotVisible):
        case.shares.invite(
            OWNER,
            SESSION,
            LEAD,
            "ana@example.com",
            "viewer",
            [OUTER],
        )

    assert {
        table: case.rows(f"SELECT * FROM {table} ORDER BY rowid")
        for table in ("vault_shares", "companions", "audit_events")
    } == before


def test_grant_companions_gives_current_direct_grantees_the_files(
    invitation_group_case,
):
    case = invitation_group_case
    make_share(case.database, LEAD, EDITOR, "editor")
    make_share(case.database, LEAD, VIEWER, "viewer")
    make_share(case.database, OUTER, INHERITED, "manager")

    case.shares.grant_companions(
        OWNER,
        SESSION,
        LEAD,
        [IMAGE, ATTACHMENT],
    )

    assert case.rows(
        """SELECT vault_id, user_id, role, status FROM vault_shares
           WHERE vault_id IN (?, ?) ORDER BY vault_id, user_id""",
        (IMAGE, ATTACHMENT),
    ) == [
        (IMAGE, EDITOR, "editor", "active"),
        (IMAGE, VIEWER, "viewer", "active"),
        (ATTACHMENT, EDITOR, "editor", "active"),
        (ATTACHMENT, VIEWER, "viewer", "active"),
    ]
    assert case.rows(
        "SELECT count(*) FROM vault_shares WHERE status = 'waiting'"
    ) == [(0,)]
    assert case.rows(
        """SELECT user_id, root_id, kind FROM account_feed_events
           ORDER BY user_id, root_id"""
    ) == [
        (EDITOR, IMAGE, "root.added"),
        (EDITOR, ATTACHMENT, "root.added"),
        (VIEWER, IMAGE, "root.added"),
        (VIEWER, ATTACHMENT, "root.added"),
    ]
    assert len(case.notifier.account) == 4
    with case.database.connect() as conn:
        assert vault_role(conn, EDITOR, IMAGE) is VaultRole.EDITOR
        assert vault_role(conn, VIEWER, ATTACHMENT) is VaultRole.VIEWER
        assert vault_role(conn, INHERITED, LEAD) is VaultRole.MANAGER
        assert vault_role(conn, INHERITED, IMAGE) is None
        assert conn.execute(
            """SELECT 1 FROM vault_shares
               WHERE vault_id IN (?, ?) AND user_id = ?""",
            (IMAGE, ATTACHMENT, INHERITED),
        ).fetchone() is None


def test_grant_companions_raises_lower_roles_and_preserves_higher_roles(
    invitation_group_case,
):
    case = invitation_group_case
    make_share(case.database, LEAD, EDITOR, "editor")
    make_share(case.database, LEAD, VIEWER, "viewer")
    make_share(case.database, IMAGE, EDITOR, "viewer")
    make_share(case.database, IMAGE, VIEWER, "manager")

    case.shares.grant_companions(
        OWNER,
        SESSION,
        LEAD,
        [IMAGE, ATTACHMENT],
    )

    assert case.rows(
        """SELECT vault_id, user_id, role FROM vault_shares
           WHERE vault_id IN (?, ?) ORDER BY vault_id, user_id""",
        (IMAGE, ATTACHMENT),
    ) == [
        (IMAGE, EDITOR, "editor"),
        (IMAGE, VIEWER, "manager"),
        (ATTACHMENT, EDITOR, "editor"),
        (ATTACHMENT, VIEWER, "viewer"),
    ]
    assert case.rows(
        """SELECT user_id, root_id, kind FROM account_feed_events
           ORDER BY user_id, root_id"""
    ) == [
        (EDITOR, IMAGE, "root.updated"),
        (EDITOR, ATTACHMENT, "root.added"),
        (VIEWER, ATTACHMENT, "root.added"),
    ]


def test_an_unticked_companion_stays_invisible(invitation_group_case):
    case = invitation_group_case
    case.invite(recipient="ana@example.com", with_roots=[IMAGE])
    ana_invitation, = case.shares.my_invitations(ANA)
    case.shares.accept(ANA, SESSION, ana_invitation.id)
    case.invite(recipient="ben@example.com", with_roots=[])
    ben_invitation, = case.shares.my_invitations(BEN)
    case.shares.accept(BEN, SESSION, ben_invitation.id)

    with case.database.connect() as conn:
        assert vault_role(conn, ANA, IMAGE) is VaultRole.EDITOR
        assert vault_role(conn, BEN, LEAD) is VaultRole.EDITOR
        assert vault_role(conn, BEN, IMAGE) is None
    assert case.rows(
        "SELECT vault_id FROM vault_shares WHERE user_id = ? ORDER BY vault_id",
        (BEN,),
    ) == [(LEAD,)]


def test_companions_route_is_guarded_and_returns_no_content(share_api):
    app, client, _, pairs = share_api
    companion = "15" * 16
    session = pairs[OWNER].device_session_id
    app.root_service.create_root(
        OWNER,
        session,
        root_id=companion,
        name="Image.png",
        kind="file",
    )
    friend = "02" * 16
    make_share(app.database, "10" * 16, friend, "viewer")
    path = f"/v2/roots/{'10' * 16}/companions"

    _error(client.post(path, content=b"{broken"), 401, "auth_missing")
    response = client.post(
        path,
        headers={
            **_auth(pairs[OWNER].access_token),
            "X-Akashic-Client-Revision": "7",
        },
        json={"root_ids": [companion]},
    )

    assert (response.status_code, response.content) == (204, b"")
    with app.database.connect() as conn:
        assert vault_role(conn, friend, companion) is VaultRole.VIEWER
