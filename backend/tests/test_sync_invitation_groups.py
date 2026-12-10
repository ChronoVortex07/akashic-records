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


def test_inviting_the_owner_is_a_noop_and_does_not_relink_companions(
    invitation_group_case,
):
    case = invitation_group_case
    with case.database.connect() as conn:
        conn.execute(
            """INSERT INTO companions(root_id, lead_root_id, created_at)
               SELECT ?, ?, created_at FROM vaults WHERE id = ?""",
            (IMAGE, OUTER, IMAGE),
        )
    before = case.rows(
        "SELECT root_id, lead_root_id, created_at FROM companions"
    )

    case.invite(recipient="owner@example.com", with_roots=[IMAGE])

    assert case.rows("SELECT * FROM vault_shares") == []
    assert case.rows(
        "SELECT root_id, lead_root_id, created_at FROM companions"
    ) == before
    assert case.rows("SELECT * FROM account_feed_events") == []


def test_companions_join_an_existing_waiting_lead_invitation(
    invitation_group_case,
):
    case = invitation_group_case
    case.shares.invite(
        OWNER,
        SESSION,
        LEAD,
        "ana@example.com",
        "viewer",
    )
    with case.database.connect() as conn:
        lead_id = conn.execute(
            "SELECT id FROM vault_shares WHERE vault_id = ?",
            (LEAD,),
        ).fetchone()[0]
        # Model a waiting invitation created before invitation groups existed.
        conn.execute(
            "UPDATE vault_shares SET group_id = NULL WHERE id = ?",
            (lead_id,),
        )

    case.shares.invite(
        OWNER,
        SESSION,
        LEAD,
        "ana@example.com",
        "manager",
        [IMAGE, ATTACHMENT],
    )

    invitation, = case.shares.my_invitations(ANA)
    assert (invitation.id, invitation.role) == (lead_id, VaultRole.VIEWER)
    assert [item.root_id for item in invitation.companions] == [
        IMAGE,
        ATTACHMENT,
    ]
    assert case.rows(
        """SELECT vault_id, role, group_id FROM vault_shares
           WHERE status = 'waiting' ORDER BY vault_id"""
    ) == [
        (LEAD, "viewer", lead_id),
        (IMAGE, "viewer", lead_id),
        (ATTACHMENT, "viewer", lead_id),
    ]

    case.shares.accept(ANA, SESSION, invitation.id)
    assert case.rows(
        "SELECT vault_id, status, user_id FROM vault_shares ORDER BY vault_id"
    ) == [
        (LEAD, "active", ANA),
        (IMAGE, "active", ANA),
        (ATTACHMENT, "active", ANA),
    ]


def test_active_lead_grantee_receives_direct_companion_grants(
    invitation_group_case,
):
    case = invitation_group_case
    make_share(case.database, LEAD, ANA, "viewer")

    case.shares.invite(
        OWNER,
        SESSION,
        LEAD,
        "ana@example.com",
        "manager",
        [IMAGE, ATTACHMENT],
    )

    assert case.rows(
        """SELECT vault_id, role, status, group_id FROM vault_shares
           WHERE user_id = ? ORDER BY vault_id""",
        (ANA,),
    ) == [
        (LEAD, "viewer", "active", None),
        (IMAGE, "viewer", "active", None),
        (ATTACHMENT, "viewer", "active", None),
    ]
    assert case.rows(
        "SELECT count(*) FROM vault_shares WHERE status = 'waiting'"
    ) == [(0,)]
    assert case.rows(
        "SELECT root_id, lead_root_id FROM companions ORDER BY root_id"
    ) == [(IMAGE, LEAD), (ATTACHMENT, LEAD)]
    assert case.rows(
        """SELECT user_id, root_id, kind FROM account_feed_events
           ORDER BY root_id"""
    ) == [
        (ANA, IMAGE, "root.added"),
        (ANA, ATTACHMENT, "root.added"),
    ]


def test_invite_skips_a_companion_already_held_at_the_lead_role(
    invitation_group_case,
):
    case = invitation_group_case
    make_share(case.database, LEAD, ANA, "editor")
    existing_id = make_share(case.database, IMAGE, ANA, "manager")
    before = case.rows(
        "SELECT id, vault_id, user_id, role, status FROM vault_shares ORDER BY vault_id"
    )

    case.invite(recipient="ana@example.com", with_roots=[IMAGE])

    assert case.rows(
        "SELECT id, vault_id, user_id, role, status FROM vault_shares ORDER BY vault_id"
    ) == before
    assert case.rows(
        "SELECT id, role FROM vault_shares WHERE vault_id = ?",
        (IMAGE,),
    ) == [(existing_id, "manager")]
    assert case.rows("SELECT * FROM companions") == []
    assert case.rows("SELECT * FROM account_feed_events") == []


def test_invite_skips_a_companion_with_an_existing_waiting_invitation(
    invitation_group_case,
):
    case = invitation_group_case
    case.shares.invite(
        OWNER,
        SESSION,
        IMAGE,
        "ana@example.com",
        "viewer",
    )
    with case.database.connect() as conn:
        existing = tuple(conn.execute(
            """SELECT id, role, group_id FROM vault_shares
               WHERE vault_id = ? AND status = 'waiting'""",
            (IMAGE,),
        ).fetchone())

    case.invite(recipient="ana@example.com", with_roots=[IMAGE, ATTACHMENT])

    invitations = case.shares.my_invitations(ANA)
    lead_invitation, = [item for item in invitations if item.vault_id == LEAD]
    image_invitation, = [item for item in invitations if item.vault_id == IMAGE]
    assert [item.root_id for item in lead_invitation.companions] == [ATTACHMENT]
    assert image_invitation.companions == []
    assert case.rows(
        """SELECT id, role, group_id FROM vault_shares
           WHERE vault_id = ? AND status = 'waiting'""",
        (IMAGE,),
    ) == [existing]
    assert case.rows(
        "SELECT root_id, lead_root_id FROM companions ORDER BY root_id"
    ) == [(ATTACHMENT, LEAD)]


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


def test_accept_preserves_a_higher_active_direct_grant(invitation_group_case):
    case = invitation_group_case
    case.shares.invite(
        OWNER,
        SESSION,
        LEAD,
        "ana@example.com",
        "viewer",
        [IMAGE],
    )
    invitation, = case.shares.my_invitations(ANA)
    active_id = make_share(case.database, LEAD, ANA, "manager")
    active_before = case.rows(
        """SELECT id, user_id, role, status, updated_at FROM vault_shares
           WHERE id = ?""",
        (active_id,),
    )

    accepted = case.shares.accept(ANA, SESSION, invitation.id)

    assert (accepted.id, accepted.role) == (LEAD, VaultRole.MANAGER)
    assert case.rows(
        """SELECT id, user_id, role, status, updated_at FROM vault_shares
           WHERE id = ?""",
        (active_id,),
    ) == active_before
    assert case.rows(
        """SELECT id, role FROM vault_shares
           WHERE vault_id = ? AND status = 'active'""",
        (LEAD,),
    ) == [(active_id, "manager")]
    assert case.rows(
        "SELECT status FROM vault_shares WHERE id = ?",
        (invitation.id,),
    )[0][0] not in {"waiting", "active"}
    assert case.rows(
        """SELECT root_id, kind FROM account_feed_events
           WHERE user_id = ? AND root_id = ?""",
        (ANA, LEAD),
    ) == []
    assert case.rows(
        "SELECT target_id FROM kick_outbox WHERE target_id = ?",
        (f"{ANA}:{LEAD}",),
    ) == []


def test_accept_raises_a_lower_active_direct_grant(invitation_group_case):
    case = invitation_group_case
    case.shares.invite(
        OWNER,
        SESSION,
        LEAD,
        "ana@example.com",
        "editor",
        [IMAGE],
    )
    invitation, = case.shares.my_invitations(ANA)
    active_id = make_share(case.database, IMAGE, ANA, "viewer")
    with case.database.connect() as conn:
        companion_invitation_id = conn.execute(
            """SELECT id FROM vault_shares
               WHERE group_id = ? AND vault_id = ? AND status = 'waiting'""",
            (invitation.id, IMAGE),
        ).fetchone()[0]

    case.shares.accept(ANA, SESSION, invitation.id)

    assert case.rows(
        """SELECT id, role FROM vault_shares
           WHERE vault_id = ? AND status = 'active'""",
        (IMAGE,),
    ) == [(active_id, "editor")]
    assert case.rows(
        "SELECT status FROM vault_shares WHERE id = ?",
        (companion_invitation_id,),
    )[0][0] not in {"waiting", "active"}
    assert case.rows(
        """SELECT root_id, kind FROM account_feed_events
           WHERE user_id = ? AND root_id = ?""",
        (ANA, IMAGE),
    ) == [(IMAGE, "root.updated")]
    assert case.rows(
        "SELECT target_id FROM kick_outbox WHERE target_id = ?",
        (f"{ANA}:{IMAGE}",),
    ) == [(f"{ANA}:{IMAGE}",)]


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


def test_withdrawing_the_lead_withdraws_the_group_and_allows_reinvite(
    invitation_group_case,
):
    case = invitation_group_case
    case.invite()
    invitation, = case.shares.my_invitations(ANA)

    case.shares.withdraw(OWNER, SESSION, LEAD, invitation.id)

    assert case.shares.my_invitations(ANA) == []
    assert case.rows(
        "SELECT vault_id, status FROM vault_shares ORDER BY vault_id"
    ) == [
        (LEAD, "withdrawn"),
        (IMAGE, "withdrawn"),
        (ATTACHMENT, "withdrawn"),
    ]
    case.invite()
    replacement, = case.shares.my_invitations(ANA)
    assert [item.root_id for item in replacement.companions] == [
        IMAGE,
        ATTACHMENT,
    ]
    assert case.rows(
        "SELECT vault_id FROM vault_shares WHERE status = 'waiting' ORDER BY vault_id"
    ) == [(LEAD,), (IMAGE,), (ATTACHMENT,)]

    with case.database.connect() as conn:
        companion_id = conn.execute(
            """SELECT id FROM vault_shares
               WHERE group_id = ? AND vault_id = ? AND status = 'waiting'""",
            (replacement.id, IMAGE),
        ).fetchone()[0]
    case.shares.withdraw(OWNER, SESSION, IMAGE, companion_id)

    remaining, = case.shares.my_invitations(ANA)
    assert [item.root_id for item in remaining.companions] == [ATTACHMENT]
    assert case.rows(
        """SELECT vault_id, status FROM vault_shares
           WHERE group_id = ? ORDER BY vault_id""",
        (replacement.id,),
    ) == [
        (LEAD, "waiting"),
        (IMAGE, "withdrawn"),
        (ATTACHMENT, "waiting"),
    ]
    case.shares.accept(ANA, SESSION, remaining.id)
    assert case.rows(
        """SELECT vault_id, status FROM vault_shares
           WHERE group_id = ? ORDER BY vault_id""",
        (replacement.id,),
    ) == [
        (LEAD, "active"),
        (IMAGE, "withdrawn"),
        (ATTACHMENT, "active"),
    ]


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
