from __future__ import annotations

import secrets
from contextlib import nullcontext
from dataclasses import dataclass

import pytest

from knowledge_api.audit import AuditLog
from knowledge_api.db import Database
from knowledge_api.sync.account_feed import AccountFeed, AccountFeedCoordinator
from knowledge_api.sync.policy import NotVisible, VaultRole, vault_role
from knowledge_api.sync.roots import RootService
from knowledge_api.sync.shares import ShareService
from tests.conftest import FakeClock, legacy_companion_links, make_share
from tests.test_account_feed import CommitCheckingNotifier
from tests.test_accounts import insert_user
from tests.test_api_shares import share_api
from tests.test_api_sync import FakeSyncClient, NOTE_ID
from tests.test_api_v2 import _auth, _error
from tests.test_sync_split import B, N, split_case, sync_case


OWNER, OTHER_OWNER = (value * 16 for value in ("01", "02"))
ANA, BEN, EDITOR, VIEWER, INHERITED = (
    value * 16 for value in ("03", "04", "05", "06", "07")
)
OUTER, LEAD, IMAGE, ATTACHMENT, FOREIGN = (
    value * 16 for value in ("10", "11", "12", "13", "14")
)
SESSION = "20" * 16
SPLIT_NOTE, SPLIT_IMAGE = (value * 16 for value in ("31", "32"))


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

    def roles(self, user_id: str) -> dict[str, VaultRole]:
        return {root.id: root.role for root in self.roots.list_roots(user_id, 7)}

    def coverage(self) -> list[tuple]:
        return self.rows(
            """SELECT c.lead_share_id, member.vault_id FROM companion_coverage AS c
               JOIN vault_shares AS member ON member.id = c.companion_share_id
               ORDER BY member.vault_id, c.lead_share_id"""
        )

    def uncovered(self, lead_share_id: str) -> list[str]:
        with self.database.connect() as conn:
            lead = conn.execute(
                "SELECT * FROM vault_shares WHERE id = ? AND status = 'active'", (lead_share_id,),
            ).fetchone()
            if lead is None:
                return []
            return [
                row["vault_id"] for row, role in self.shares._membership_changes(conn, lead)[1:]
                if role is None
            ]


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
    shares = ShareService(database, AuditLog(database, clock), clock, account_events, sync_client=FakeSyncClient())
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
    assert case.coverage() == [
        (lead_id, IMAGE), (lead_id, ATTACHMENT),
    ]

    case.shares.accept(ANA, SESSION, invitation.id)
    assert case.rows(
        "SELECT vault_id, status, user_id FROM vault_shares ORDER BY vault_id"
    ) == [
        (LEAD, "active", ANA),
        (IMAGE, "active", ANA),
        (ATTACHMENT, "active", ANA),
    ]


@pytest.mark.parametrize("operation", ["invite", "grant_companions"])
def test_active_lead_grantee_receives_direct_companion_grants(
    invitation_group_case, operation,
):
    case = invitation_group_case
    lead_id = make_share(case.database, LEAD, ANA, "viewer")

    if operation == "invite":
        case.shares.invite(OWNER, SESSION, LEAD, "ana@example.com", "manager", [IMAGE, ATTACHMENT])
    else:
        case.shares.grant_companions(OWNER, SESSION, LEAD, [IMAGE, ATTACHMENT])

    # An unknown legacy origin does not prevent recording new companion grants.
    assert case.rows(
        """SELECT vault_id, role, status, grant_origin FROM vault_shares
           WHERE user_id = ? ORDER BY vault_id""",
        (ANA,),
    ) == [
        (LEAD, "viewer", "active", None),
        (IMAGE, "viewer", "active", "companion"),
        (ATTACHMENT, "viewer", "active", "companion"),
    ]
    assert case.uncovered(lead_id) == [IMAGE, ATTACHMENT]
    assert case.coverage() == [
        (lead_id, IMAGE), (lead_id, ATTACHMENT),
    ]
    assert case.rows(
        "SELECT count(*) FROM vault_shares WHERE status = 'waiting'"
    ) == [(0,)]
    assert case.rows(
        "SELECT root_id, lead_root_id FROM companions ORDER BY root_id"
    ) == [(IMAGE, LEAD), (ATTACHMENT, LEAD)]
    assert case.rows(
        """SELECT user_id, root_id, kind FROM account_feed_events
           WHERE user_id <> ? ORDER BY root_id""", (OWNER,),
    ) == [
        (ANA, IMAGE, "root.added"),
        (ANA, ATTACHMENT, "root.added"),
    ]
    # The owner's people view of each file refreshes; the lead's people are unchanged.
    assert case.rows(
        "SELECT root_id, kind FROM account_feed_events WHERE user_id = ? ORDER BY root_id", (OWNER,),
    ) == [(IMAGE, "root.updated"), (ATTACHMENT, "root.updated")]


def test_invite_skips_a_companion_already_held_at_the_lead_role(
    invitation_group_case,
):
    case = invitation_group_case
    lead_id = make_share(case.database, LEAD, ANA, "editor")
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
    assert case.rows("SELECT * FROM companion_coverage") == [(lead_id, existing_id, "editor")]
    assert case.uncovered(lead_id) == []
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


@pytest.mark.parametrize("operation", ["invite", "grant_companions"])
@pytest.mark.parametrize(("role", "expected"), [("manager", "manager"), ("viewer", "editor")])
def test_active_companion_grant_records_its_lead_without_relabelling_an_independent_grant(
    invitation_group_case, operation, role, expected,
):
    case = invitation_group_case
    case.invite(with_roots=[])
    lead, = case.shares.my_invitations(ANA)
    case.shares.accept(ANA, SESSION, lead.id)
    case.shares.invite(OWNER, SESSION, IMAGE, "ana@example.com", role)
    direct, = case.shares.my_invitations(ANA)
    case.shares.accept(ANA, SESSION, direct.id)

    for _ in range(2):
        if operation == "invite":
            case.invite()
        else:
            case.shares.grant_companions(OWNER, SESSION, LEAD, [IMAGE, ATTACHMENT])

    assert case.coverage() == [
        (lead.id, IMAGE), (lead.id, ATTACHMENT),
    ]
    assert case.rows(
        "SELECT id, role, grant_origin FROM vault_shares WHERE vault_id = ?", (IMAGE,),
    ) == [(direct.id, expected, "independent")]
    assert case.rows(
        "SELECT role, grant_origin FROM vault_shares WHERE vault_id = ?", (ATTACHMENT,),
    ) == [("editor", "companion")]
    assert case.uncovered(lead.id) == [ATTACHMENT]


def test_a_direct_raise_above_inherited_access_stays_independent(invitation_group_case):
    case = invitation_group_case
    make_share(case.database, OUTER, ANA, "viewer")
    case.shares.set_role(OWNER, SESSION, LEAD, ANA, "editor")
    supplier = make_share(case.database, IMAGE, ANA, "manager")
    case.shares.grant_companions(OWNER, SESSION, IMAGE, [LEAD])

    assert case.coverage() == [(supplier, LEAD)]
    assert case.rows(
        "SELECT role, grant_origin FROM vault_shares WHERE vault_id = ?", (LEAD,),
    ) == [("manager", "independent")]
    assert case.uncovered(supplier) == []


@pytest.mark.parametrize("mode", ["waiting", "active", "grant_companions"])
def test_a_group_member_used_as_a_lead_records_its_own_selection(invitation_group_case, mode):
    case = invitation_group_case
    case.invite(with_roots=[IMAGE])
    invitation, = case.shares.my_invitations(ANA)
    (image_share,), = case.rows("SELECT id FROM vault_shares WHERE vault_id = ?", (IMAGE,))
    if mode != "waiting":
        case.shares.accept(ANA, SESSION, invitation.id)

    with legacy_companion_links():
        if mode == "grant_companions":
            case.shares.grant_companions(OWNER, SESSION, IMAGE, [ATTACHMENT])
        else:
            case.shares.invite(OWNER, SESSION, IMAGE, "ana@example.com", "editor", [ATTACHMENT])
    if mode == "waiting":
        case.shares.accept(ANA, SESSION, invitation.id)

    assert case.coverage() == [
        (invitation.id, IMAGE), (image_share, ATTACHMENT),
    ]
    assert case.uncovered(invitation.id) == [IMAGE, ATTACHMENT]
    assert case.uncovered(image_share) == [ATTACHMENT]


@pytest.mark.parametrize(
    ("member", "companion"),
    [(IMAGE, ATTACHMENT), (ATTACHMENT, IMAGE)],
    ids=["member-first", "companion-first"],
)
@pytest.mark.parametrize("legacy", [False, True])
def test_colliding_member_keeps_its_own_companions_on_the_surviving_share(
    invitation_group_case, member, companion, legacy,
):
    case = invitation_group_case
    if legacy:
        survivor = make_share(case.database, member, ANA, "viewer")
    else:
        case.shares.invite(OWNER, SESSION, member, "ana@example.com", "viewer")
        direct, = case.shares.my_invitations(ANA)
        case.shares.accept(ANA, SESSION, direct.id)
        survivor = direct.id

    case.invite(with_roots=[member])
    with legacy_companion_links():
        case.shares.invite(OWNER, SESSION, member, "ana@example.com", "editor", [companion])
    invitation, = case.shares.my_invitations(ANA)
    case.shares.accept(ANA, SESSION, invitation.id)

    (companion_id,), = case.rows("SELECT id FROM vault_shares WHERE vault_id = ?", (companion,))
    assert case.rows("SELECT * FROM companion_coverage ORDER BY 1, 2") == sorted([
        (invitation.id, survivor, "editor"), (survivor, companion_id, "editor"),
    ])
    assert case.rows(
        """SELECT vault_id, role, grant_origin FROM vault_shares
           WHERE user_id = ? AND status = 'active' ORDER BY vault_id""", (ANA,),
    ) == sorted([
        (LEAD, "editor", "independent"),
        (member, "editor", None if legacy else "independent"),
        (companion, "editor", "companion"),
    ])
    assert case.uncovered(invitation.id) == []
    assert case.uncovered(survivor) == [companion]


@pytest.mark.parametrize("shared_by_lead", [False, True])
def test_colliding_member_keeps_the_origin_of_overlapping_selections(
    invitation_group_case, shared_by_lead,
):
    case = invitation_group_case
    survivor = make_share(case.database, IMAGE, ANA, "viewer")
    shared = "15" * 16
    case.roots.create_root(OWNER, SESSION, root_id=shared, name="Shared.png", kind="file")
    case.invite(with_roots=[IMAGE, shared] if shared_by_lead else [IMAGE])
    with legacy_companion_links():
        case.shares.invite(OWNER, SESSION, IMAGE, "ana@example.com", "editor", [ATTACHMENT, shared])
        case.shares.invite(OWNER, SESSION, ATTACHMENT, "ana@example.com", "editor", [shared])

    invitation, = case.shares.my_invitations(ANA)
    case.shares.accept(ANA, SESSION, invitation.id)

    (attachment_id,), = case.rows("SELECT id FROM vault_shares WHERE vault_id = ?", (ATTACHMENT,))
    edges = [
        (invitation.id, IMAGE), (survivor, ATTACHMENT),
        (survivor, shared), (attachment_id, shared),
    ]
    if shared_by_lead:
        edges.append((invitation.id, shared))
    assert sorted(case.coverage()) == sorted(edges)
    assert case.uncovered(invitation.id) == []
    assert case.uncovered(survivor) == ([ATTACHMENT] if shared_by_lead else [ATTACHMENT, shared])
    assert case.uncovered(attachment_id) == []
    case.shares.remove(OWNER, SESSION, ATTACHMENT, ANA)
    assert case.uncovered(survivor) == ([] if shared_by_lead else [shared])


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


@pytest.mark.parametrize("status", ["removed", "left"])
def test_ending_a_note_ends_its_group_companions_atomically(invitation_group_case, status):
    case = invitation_group_case
    case.invite()
    invitation, = case.shares.my_invitations(ANA)
    case.shares.accept(ANA, SESSION, invitation.id)
    share_ids = [row[0] for row in case.rows("SELECT id FROM vault_shares WHERE user_id=?", (ANA,))]
    cursor = case.feed.page(ANA, 0).cursor
    (audit_seq,), = case.rows("SELECT max(seq) FROM audit_events")
    (kick_id,), = case.rows("SELECT coalesce(max(id), 0) FROM kick_outbox")
    published = len(case.notifier.account)
    (owner_seq,), = case.rows(
        "SELECT coalesce(max(seq), 0) FROM account_feed_events WHERE user_id = ?", (OWNER,),
    )

    if status == "removed":
        case.shares.remove(OWNER, SESSION, LEAD, ANA)
    else:
        case.shares.leave(ANA, SESSION, LEAD)

    assert case.rows(
        "SELECT vault_id, status FROM vault_shares WHERE user_id=? ORDER BY vault_id", (ANA,)
    ) == sorted([(LEAD, status), (IMAGE, status), (ATTACHMENT, status)])
    audited_share_ids = [row[0] for row in case.rows(
        """SELECT target_id FROM audit_events WHERE seq > ? AND action = ?
           AND actor_user_id = ? AND device_session_id = ? ORDER BY seq""",
        (audit_seq, f"share.{status}", OWNER if status == "removed" else ANA, SESSION),
    )]
    kicked_targets = [row[0] for row in case.rows(
        "SELECT target_id FROM kick_outbox WHERE id > ? AND kind = 'user_root'", (kick_id,),
    )]
    events = case.feed.page(ANA, cursor).events
    removed_root_ids = [event.root_id for event in events if event.kind == "root.removed"]
    assert sorted(audited_share_ids) == sorted(share_ids)
    assert sorted(kicked_targets) == sorted(f"{ANA}:{root}" for root in (LEAD, IMAGE, ATTACHMENT))
    assert sorted(removed_root_ids) == sorted([LEAD, IMAGE, ATTACHMENT])
    assert case.roots.list_roots(ANA, 7) == []
    assert [item for item in case.notifier.account[published:] if item[0] == ANA] == [
        (ANA, event.seq) for event in events
    ]
    # The owner's people view of the note and each file refreshes once.
    assert case.rows(
        "SELECT root_id, kind FROM account_feed_events WHERE user_id = ? AND seq > ? ORDER BY root_id",
        (OWNER, owner_seq),
    ) == [(root, "root.updated") for root in (LEAD, IMAGE, ATTACHMENT)]


def test_removing_an_image_does_not_remove_its_lead_or_siblings(invitation_group_case):
    case = invitation_group_case
    case.invite()
    invitation, = case.shares.my_invitations(ANA)
    case.shares.accept(ANA, SESSION, invitation.id)
    case.invite(recipient="ben@example.com", with_roots=[IMAGE])
    ben, = case.shares.my_invitations(BEN)
    case.shares.accept(BEN, SESSION, ben.id)
    cursor = case.feed.page(ANA, 0).cursor

    case.shares.remove(OWNER, SESSION, IMAGE, ANA)

    assert case.rows(
        "SELECT vault_id, status FROM vault_shares WHERE user_id=? ORDER BY vault_id", (ANA,)
    ) == [(LEAD, "active"), (IMAGE, "removed"), (ATTACHMENT, "active")]
    assert [(e.kind, e.root_id) for e in case.feed.page(ANA, cursor).events] == [
        ("root.removed", IMAGE),
    ]
    assert case.rows("SELECT target_id FROM kick_outbox") == [(f"{ANA}:{IMAGE}",)]

    second = "15" * 16
    case.roots.create_root(OWNER, SESSION, root_id=second, name="Second.md", kind="file")
    case.shares.invite(OWNER, SESSION, second, "ana@example.com", "editor", [IMAGE])
    replacement, = case.shares.my_invitations(ANA)
    case.shares.accept(ANA, SESSION, replacement.id)
    assert next(r.lead_root_id for r in case.roots.list_roots(ANA, 7) if r.id == IMAGE) == second
    cursor = case.feed.page(ANA, 0).cursor
    case.shares.remove(OWNER, SESSION, second, ANA)

    assert {r.id for r in case.roots.list_roots(ANA, 7)} == {LEAD, ATTACHMENT}
    assert case.rows(
        "SELECT status FROM vault_shares WHERE user_id = ? AND vault_id = ?", (ANA, IMAGE),
    ) == [("removed",), ("removed",)]
    assert [(e.kind, e.root_id) for e in case.feed.page(ANA, cursor).events] == [
        ("root.removed", IMAGE), ("root.removed", second),
    ]
    assert case.uncovered(ben.id) == [IMAGE]
    assert {r.id for r in case.roots.list_roots(BEN, 7)} == {LEAD, IMAGE}


def test_leaving_an_image_preserves_a_pending_grant_for_the_same_recipient(invitation_group_case):
    case = invitation_group_case
    case.invite(with_roots=[])
    first, = case.shares.my_invitations(ANA)
    case.shares.accept(ANA, SESSION, first.id)
    case.shares.invite(OWNER, SESSION, ATTACHMENT, "ana@example.com", "editor", [IMAGE])
    pending, = case.shares.my_invitations(ANA)
    case.shares.grant_companions(OWNER, SESSION, LEAD, [IMAGE])

    case.shares.leave(ANA, SESSION, IMAGE)
    assert case.shares.my_invitations(ANA) == [pending]
    case.shares.accept(ANA, SESSION, pending.id)
    assert case.uncovered(pending.id) == [IMAGE]
    case.shares.leave(ANA, SESSION, ATTACHMENT)
    assert {r.id for r in case.roots.list_roots(ANA, 7)} == {LEAD}


def test_leaving_a_note_ends_direct_companion_access_despite_a_separate_folder(invitation_group_case):
    case = invitation_group_case
    with case.database.connect() as conn:
        conn.execute("UPDATE vaults SET parent_root_id = ? WHERE id = ?", (OUTER, IMAGE))
    make_share(case.database, OUTER, ANA, "viewer")
    make_share(case.database, LEAD, ANA, "editor")
    case.shares.grant_companions(OWNER, SESSION, LEAD, [IMAGE, ATTACHMENT])
    cursor = case.feed.page(ANA, 0).cursor

    case.shares.leave(ANA, SESSION, LEAD)

    assert case.rows(
        "SELECT vault_id, status FROM vault_shares WHERE user_id=? ORDER BY vault_id", (ANA,)
    ) == [(OUTER, "active"), (LEAD, "left"), (IMAGE, "left"), (ATTACHMENT, "left")]
    assert [(e.kind, e.root_id) for e in case.feed.page(ANA, cursor).events] == [
        ("root.updated", LEAD), ("root.updated", IMAGE), ("root.removed", ATTACHMENT),
    ]
    assert {r.id: r.role for r in case.roots.list_roots(ANA, 7)}[IMAGE] == VaultRole.VIEWER
    case.shares.remove(OWNER, SESSION, OUTER, ANA)
    assert case.roots.list_roots(ANA, 7) == []


@pytest.mark.parametrize("also_from_lead", [False, True])
def test_an_ending_companion_cannot_keep_its_own_attachment_active(invitation_group_case, also_from_lead):
    case = invitation_group_case
    case.invite(with_roots=[IMAGE, ATTACHMENT] if also_from_lead else [IMAGE])
    invitation, = case.shares.my_invitations(ANA)
    case.shares.accept(ANA, SESSION, invitation.id)
    with legacy_companion_links():
        case.shares.grant_companions(OWNER, SESSION, IMAGE, [ATTACHMENT])
    cursor = case.feed.page(ANA, 0).cursor

    case.shares.remove(OWNER, SESSION, LEAD, ANA)

    assert case.roots.list_roots(ANA, 7) == []
    assert [(e.kind, e.root_id) for e in case.feed.page(ANA, cursor).events] == [
        ("root.removed", root) for root in (LEAD, IMAGE, ATTACHMENT)
    ]
    assert case.rows("SELECT count(*) FROM audit_events WHERE action = 'share.removed'") == [(3,)]


def test_coverage_assertions_follow_the_production_cascade_through_a_cycle(invitation_group_case):
    case = invitation_group_case
    case.invite(with_roots=[IMAGE])
    invitation, = case.shares.my_invitations(ANA)
    case.shares.accept(ANA, SESSION, invitation.id)
    with legacy_companion_links():
        case.shares.grant_companions(OWNER, SESSION, IMAGE, [ATTACHMENT])
        case.shares.grant_companions(OWNER, SESSION, ATTACHMENT, [IMAGE])

    predicted = case.uncovered(invitation.id)
    case.shares.remove(OWNER, SESSION, LEAD, ANA)
    ended = case.rows(
        "SELECT vault_id FROM vault_shares WHERE status = 'removed' AND id <> ? ORDER BY vault_id",
        (invitation.id,),
    )
    assert predicted == [root for root, in ended] == [IMAGE, ATTACHMENT]


@pytest.mark.parametrize("operation", ["remove", "leave"])
@pytest.mark.parametrize("manager_first", [True, False])
@pytest.mark.parametrize("independent", [None, "editor", "manager"])
def test_ending_a_higher_role_selection_recomputes_the_surviving_role(
    invitation_group_case, operation, manager_first, independent,
):
    case = invitation_group_case
    if independent:
        case.shares.invite(OWNER, SESSION, IMAGE, "ana@example.com", independent)
        direct, = case.shares.my_invitations(ANA)
        case.shares.accept(ANA, SESSION, direct.id)
    leads = [(LEAD, "manager"), (ATTACHMENT, "viewer")]
    for root, role in (leads if manager_first else reversed(leads)):
        case.shares.invite(OWNER, SESSION, root, "ana@example.com", role, [IMAGE])
        invitation, = case.shares.my_invitations(ANA)
        case.shares.accept(ANA, SESSION, invitation.id)
    (image_share, before), = case.rows(
        "SELECT id, role FROM vault_shares WHERE vault_id = ? AND status = 'active'", (IMAGE,),
    )
    assert before == "manager"
    if independent is None:
        image = next(r for r in case.roots.list_roots(ANA, 7) if r.id == IMAGE)
        assert image.lead_root_id == LEAD
    cursor = case.feed.page(ANA, 0).cursor
    (kick,), = case.rows("SELECT coalesce(max(id), 0) FROM kick_outbox")
    (audit,), = case.rows("SELECT max(seq) FROM audit_events")

    if operation == "remove":
        case.shares.remove(OWNER, SESSION, LEAD, ANA)
    else:
        case.shares.leave(ANA, SESSION, LEAD)

    expected = independent or "viewer"
    assert {r.id: r.role for r in case.roots.list_roots(ANA, 7)} == {
        ATTACHMENT: "viewer", IMAGE: expected,
    }
    changed = expected != "manager"
    assert case.rows(
        """SELECT action, json_extract(details_json, '$.old_role'), json_extract(details_json, '$.role')
           FROM audit_events WHERE seq > ? AND target_id = ?""", (audit, image_share),
    ) == ([("share.role_changed", "manager", expected)] if changed else [])
    events = [e for e in case.feed.page(ANA, cursor).events if e.root_id == IMAGE]
    assert [(e.kind, e.root.role) for e in events] == ([("root.updated", expected)] if changed else [])
    if independent is None:
        assert events[0].root.lead_root_id == ATTACHMENT
    assert case.rows(
        "SELECT kind FROM kick_outbox WHERE id > ? AND target_id = ?", (kick, f"{ANA}:{IMAGE}"),
    ) == ([("user_root",)] if changed else [])
    case.shares.remove(OWNER, SESSION, ATTACHMENT, ANA)
    assert {r.id: r.role for r in case.roots.list_roots(ANA, 7)} == (
        {IMAGE: independent} if independent else {}
    )


@pytest.mark.parametrize("second_role", ["viewer", "manager"])
@pytest.mark.parametrize("demote", [False, True])
def test_explicit_file_role_survives_removal_of_another_supplier(
    invitation_group_case, second_role, demote,
):
    case = invitation_group_case
    second = "15" * 16
    case.roots.create_root(OWNER, SESSION, root_id=second, name="Second.md", kind="file")
    case.shares.invite(OWNER, SESSION, LEAD, "ana@example.com", "viewer", [IMAGE])
    first, = case.shares.my_invitations(ANA)
    case.shares.accept(ANA, SESSION, first.id)
    case.shares.set_role(OWNER, SESSION, IMAGE, ANA, "editor")
    if demote:
        case.shares.set_role(OWNER, SESSION, IMAGE, ANA, "viewer")
    explicit = "viewer" if demote else "editor"

    case.shares.invite(OWNER, SESSION, second, "ana@example.com", second_role, [IMAGE])
    other, = case.shares.my_invitations(ANA)
    case.shares.accept(ANA, SESSION, other.id)
    (image_share, role), = case.rows(
        "SELECT id, role FROM vault_shares WHERE vault_id = ? AND status = 'active'", (IMAGE,),
    )
    assert role == ("manager" if second_role == "manager" else explicit)
    (kick,), = case.rows("SELECT coalesce(max(id), 0) FROM kick_outbox")
    (audit,), = case.rows("SELECT max(seq) FROM audit_events")

    case.shares.remove(OWNER, SESSION, second, ANA)

    assert case.roles(ANA)[IMAGE] == explicit
    changed = second_role == "manager"
    assert case.rows(
        """SELECT action, json_extract(details_json, '$.role')
           FROM audit_events WHERE seq > ? AND target_id = ?""", (audit, image_share),
    ) == ([("share.role_changed", explicit)] if changed else [])
    assert case.rows(
        "SELECT kind FROM kick_outbox WHERE id > ? AND target_id = ?", (kick, f"{ANA}:{IMAGE}"),
    ) == ([("user_root",)] if changed else [])
    case.shares.remove(OWNER, SESSION, LEAD, ANA)
    assert case.roles(ANA) == {}


def test_explicit_file_promotion_needs_live_support_even_in_a_cycle(invitation_group_case):
    case = invitation_group_case
    make_share(case.database, LEAD, ANA, "viewer")
    case.shares.grant_companions(OWNER, SESSION, LEAD, [IMAGE])
    case.shares.set_role(OWNER, SESSION, IMAGE, ANA, "editor")
    with legacy_companion_links():
        case.shares.grant_companions(OWNER, SESSION, IMAGE, [ATTACHMENT])
        case.shares.grant_companions(OWNER, SESSION, ATTACHMENT, [IMAGE])
        make_share(case.database, OUTER, ANA, "manager")
        case.shares.grant_companions(OWNER, SESSION, OUTER, [IMAGE])
    assert case.roles(ANA)[IMAGE] == "manager"

    case.shares.leave(ANA, SESSION, OUTER)

    assert case.roles(ANA) == {LEAD: "viewer", IMAGE: "editor", ATTACHMENT: "editor"}
    case.shares.leave(ANA, SESSION, LEAD)
    assert case.roles(ANA) == {}


@pytest.mark.parametrize("downgrade", [True, False])
def test_surviving_selection_cannot_regain_a_role_it_never_had_or_lost(
    invitation_group_case, downgrade,
):
    case = invitation_group_case
    make_share(case.database, LEAD, ANA, "manager" if downgrade else "viewer")
    case.shares.grant_companions(OWNER, SESSION, LEAD, [IMAGE])
    if downgrade:
        case.shares.set_role(OWNER, SESSION, IMAGE, ANA, "viewer")
    else:
        # Raising the note later does not offer a higher role on its image.
        case.shares.set_role(OWNER, SESSION, LEAD, ANA, "manager")
    assert {r.id: r.role for r in case.roots.list_roots(ANA, 7)}[IMAGE] == "viewer"
    make_share(case.database, ATTACHMENT, ANA, "manager")
    case.shares.grant_companions(OWNER, SESSION, ATTACHMENT, [IMAGE])
    assert {r.id: r.role for r in case.roots.list_roots(ANA, 7)}[IMAGE] == "manager"

    case.shares.remove(OWNER, SESSION, ATTACHMENT, ANA)

    assert {r.id: r.role for r in case.roots.list_roots(ANA, 7)}[IMAGE] == "viewer"
    case.shares.remove(OWNER, SESSION, LEAD, ANA)
    assert case.roots.list_roots(ANA, 7) == []


def test_skipped_waiting_selection_cannot_keep_a_temporary_manager_role(invitation_group_case):
    case = invitation_group_case
    case.shares.invite(OWNER, SESSION, LEAD, "ana@example.com", "manager")
    note_b, = case.shares.my_invitations(ANA)
    case.shares.accept(ANA, SESSION, note_b.id)
    case.shares.invite(OWNER, SESSION, IMAGE, "ana@example.com", "viewer")
    image, = case.shares.my_invitations(ANA)

    case.shares.invite(OWNER, SESSION, LEAD, "ana@example.com", "manager", [IMAGE])
    accepted = case.shares.accept(ANA, SESSION, image.id)
    assert accepted.role is VaultRole.VIEWER

    note_a = "15" * 16
    case.roots.create_root(OWNER, SESSION, root_id=note_a, name="A.md", kind="file")
    case.shares.invite(OWNER, SESSION, note_a, "ana@example.com", "manager", [IMAGE])
    temporary, = case.shares.my_invitations(ANA)
    case.shares.accept(ANA, SESSION, temporary.id)
    assert case.roles(ANA)[IMAGE] == "manager"
    contributions = case.rows("SELECT * FROM companion_coverage ORDER BY 1")

    case.shares.remove(OWNER, SESSION, note_a, ANA)

    assert case.roles(ANA) == {LEAD: "manager", IMAGE: "viewer"}
    assert contributions == sorted([(note_b.id, image.id, "viewer"), (temporary.id, image.id, "manager")])


@pytest.mark.parametrize("merge", [False, True], ids=["raise-after-accept", "merge-at-accept"])
def test_skipped_selection_respects_a_waiting_role_reduced_before_acceptance(
    invitation_group_case, merge,
):
    case = invitation_group_case
    case.shares.invite(OWNER, SESSION, LEAD, "ana@example.com", "manager", [ATTACHMENT])
    with legacy_companion_links():
        case.shares.invite(OWNER, SESSION, ATTACHMENT, "ana@example.com", "manager", [IMAGE])
    group, = case.shares.my_invitations(ANA)
    (middle,), = case.rows("SELECT id FROM vault_shares WHERE vault_id = ?", (ATTACHMENT,))
    make_share(case.database, OUTER, ANA, "viewer")
    case.shares.invite(OWNER, SESSION, OUTER, "ana@example.com", "viewer", [IMAGE])
    other = "15" * 16
    case.roots.create_root(OWNER, SESSION, root_id=other, name="Other.md", kind="file")
    case.shares.invite(OWNER, SESSION, other, "ana@example.com", "manager", [IMAGE])
    skipped, = [item for item in case.shares.my_invitations(ANA) if item.vault_id == other]

    # The waiting image can itself select a file already held at manager.
    file = "16" * 16
    case.roots.create_root(OWNER, SESSION, root_id=file, name="File.pdf", kind="file")
    held = make_share(case.database, file, ANA, "manager")
    with legacy_companion_links():
        case.shares.invite(OWNER, SESSION, IMAGE, "ana@example.com", "manager", [file])

    # The other invitation still waits. Only the active viewer supports the image.
    case.shares.withdraw(OWNER, SESSION, ATTACHMENT, middle)
    assert case.rows("SELECT role FROM vault_shares WHERE vault_id = ?", (IMAGE,)) == [("viewer",)]

    make_share(case.database, ATTACHMENT, ANA, "manager")
    if merge:
        with legacy_companion_links():
            case.shares.grant_companions(OWNER, SESSION, ATTACHMENT, [IMAGE])
    case.shares.accept(ANA, SESSION, group.id)
    case.shares.accept(ANA, SESSION, skipped.id)
    if not merge:
        with legacy_companion_links():
            case.shares.grant_companions(OWNER, SESSION, ATTACHMENT, [IMAGE])
    assert case.roles(ANA)[IMAGE] == "manager"
    case.shares.remove(OWNER, SESSION, ATTACHMENT, ANA)

    assert case.roles(ANA)[IMAGE] == "viewer"
    assert case.rows(
        "SELECT role FROM companion_coverage WHERE companion_share_id = ?", (held,),
    ) == [("viewer",)]


@pytest.mark.parametrize("downgrade", ["set_role", "remove"])
def test_skipped_selection_respects_a_direct_downgrade_while_the_note_waits(
    invitation_group_case, downgrade,
):
    case = invitation_group_case
    make_share(case.database, IMAGE, ANA, "viewer")
    make_share(case.database, ATTACHMENT, ANA, "manager")
    case.shares.grant_companions(OWNER, SESSION, ATTACHMENT, [IMAGE])
    case.shares.invite(OWNER, SESSION, LEAD, "ana@example.com", "manager", [IMAGE])
    skipped, = case.shares.my_invitations(ANA)
    if downgrade == "set_role":
        case.shares.set_role(OWNER, SESSION, IMAGE, ANA, "viewer")
    else:
        case.shares.remove(OWNER, SESSION, ATTACHMENT, ANA)
        make_share(case.database, ATTACHMENT, ANA, "manager")
    case.shares.accept(ANA, SESSION, skipped.id)
    assert case.roles(ANA)[IMAGE] == "viewer"

    case.shares.grant_companions(OWNER, SESSION, ATTACHMENT, [IMAGE])
    assert case.roles(ANA)[IMAGE] == "manager"
    case.shares.remove(OWNER, SESSION, ATTACHMENT, ANA)

    assert case.roles(ANA)[IMAGE] == "viewer"


@pytest.mark.parametrize("operation", ["invite", "grant_companions"])
def test_skipped_selection_cannot_copy_an_inherited_role_to_a_direct_share(
    invitation_group_case, operation,
):
    case = invitation_group_case
    with case.database.connect() as conn:
        conn.execute("UPDATE vaults SET parent_root_id = ? WHERE id = ?", (OUTER, IMAGE))
    supplier = make_share(case.database, LEAD, ANA, "manager")
    image = make_share(case.database, IMAGE, ANA, "editor")
    make_share(case.database, OUTER, ANA, "manager")

    if operation == "invite":
        case.shares.invite(OWNER, SESSION, LEAD, "ana@example.com", "manager", [IMAGE])
    else:
        case.shares.grant_companions(OWNER, SESSION, LEAD, [IMAGE])
    case.shares.remove(OWNER, SESSION, OUTER, ANA)
    assert case.roles(ANA)[IMAGE] == "editor"

    temporary = make_share(case.database, ATTACHMENT, ANA, "manager")
    case.shares.grant_companions(OWNER, SESSION, ATTACHMENT, [IMAGE])
    assert case.roles(ANA)[IMAGE] == "manager"
    contributions = case.rows("SELECT * FROM companion_coverage ORDER BY 1")
    case.shares.remove(OWNER, SESSION, ATTACHMENT, ANA)

    assert case.roles(ANA)[IMAGE] == "editor"
    assert contributions == sorted([(supplier, image, "editor"), (temporary, image, "manager")])


@pytest.mark.parametrize("operation", ["invite", "grant_companions"])
def test_a_cycle_cannot_keep_a_departed_suppliers_manager_role(invitation_group_case, operation):
    case = invitation_group_case
    make_share(case.database, LEAD, ANA, "manager")
    make_share(case.database, OUTER, ANA, "viewer")
    with legacy_companion_links():
        for lead, member in ((LEAD, IMAGE), (IMAGE, ATTACHMENT), (ATTACHMENT, IMAGE), (OUTER, IMAGE)):
            if operation == "invite":
                case.shares.invite(OWNER, SESSION, lead, "ana@example.com", "viewer", [member])
            else:
                case.shares.grant_companions(OWNER, SESSION, lead, [member])
    assert {r.id: r.role for r in case.roots.list_roots(ANA, 7)}[ATTACHMENT] == "manager"

    case.shares.remove(OWNER, SESSION, LEAD, ANA)

    assert {r.id: r.role for r in case.roots.list_roots(ANA, 7)} == {
        OUTER: "viewer", LEAD: "viewer", IMAGE: "viewer", ATTACHMENT: "viewer",
    }


def test_projection_prefers_transitive_write_support_over_a_nearer_viewer(invitation_group_case):
    case = invitation_group_case
    make_share(case.database, OUTER, ANA, "viewer")
    make_share(case.database, LEAD, ANA, "manager")
    with legacy_companion_links():
        for lead, member in ((OUTER, IMAGE), (LEAD, ATTACHMENT), (ATTACHMENT, IMAGE), (IMAGE, ATTACHMENT)):
            case.shares.grant_companions(OWNER, SESSION, lead, [member])

    def companions():
        return {
            r.id: (r.role, r.lead_root_id) for r in case.roots.list_roots(ANA, 7)
            if r.id in (IMAGE, ATTACHMENT)
        }

    assert companions() == {IMAGE: ("manager", ATTACHMENT), ATTACHMENT: ("manager", LEAD)}
    case.shares.leave(ANA, SESSION, LEAD)
    assert companions() == {IMAGE: ("viewer", OUTER), ATTACHMENT: ("viewer", IMAGE)}


def test_projection_prefers_visible_write_support_when_the_manager_is_hidden(invitation_group_case):
    case = invitation_group_case
    viewer = "15" * 16
    case.roots.create_root(OWNER, SESSION, root_id=viewer, name="Viewer.md", kind="file")
    for lead, role in ((viewer, "viewer"), (ATTACHMENT, "editor"), (LEAD, "manager")):
        make_share(case.database, lead, ANA, role)
        case.shares.grant_companions(OWNER, SESSION, lead, [IMAGE])

    case.roots.trash_root(OWNER, SESSION, OUTER)

    image = next(r for r in case.roots.list_roots(ANA, 7) if r.id == IMAGE)
    assert (image.role, image.lead_root_id) == ("manager", ATTACHMENT)
    case.shares.leave(ANA, SESSION, ATTACHMENT)
    assert case.roles(ANA)[IMAGE] == "viewer"


def test_projection_reaches_reciprocal_companions_from_their_only_support(invitation_group_case):
    case = invitation_group_case
    # The first placement link predates Ana's grant. Preferring it would
    # project Image <-> Brief and hide both losses from Note's Leave.
    case.shares.grant_companions(OWNER, SESSION, ATTACHMENT, [IMAGE])
    make_share(case.database, LEAD, ANA, "editor")
    case.shares.grant_companions(OWNER, SESSION, LEAD, [IMAGE])
    with legacy_companion_links():
        case.shares.grant_companions(OWNER, SESSION, IMAGE, [ATTACHMENT])
        case.shares.grant_companions(OWNER, SESSION, ATTACHMENT, [IMAGE])

    projected = {r.id: r.lead_root_id for r in case.roots.list_roots(ANA, 7)}
    assert projected == {LEAD: None, IMAGE: LEAD, ATTACHMENT: IMAGE}
    case.roots.trash_root(OWNER, SESSION, OUTER)
    assert {r.id: r.lead_root_id for r in case.roots.list_roots(ANA, 7)} == {
        IMAGE: None, ATTACHMENT: None,
    }
    case.roots.restore_root(OWNER, SESSION, OUTER)
    case.shares.leave(ANA, SESSION, LEAD)
    assert case.roots.list_roots(ANA, 7) == []


@pytest.mark.parametrize("external_supplier", [False, True])
def test_reciprocal_companions_need_a_surviving_supplier(invitation_group_case, external_supplier):
    case = invitation_group_case
    case.invite()
    invitation, = case.shares.my_invitations(ANA)
    case.shares.accept(ANA, SESSION, invitation.id)
    with legacy_companion_links():
        case.shares.grant_companions(OWNER, SESSION, IMAGE, [ATTACHMENT])
        case.shares.grant_companions(OWNER, SESSION, ATTACHMENT, [IMAGE])
    second = "15" * 16
    if external_supplier:
        # Only the image has an outside supplier. It must support the attachment in turn.
        case.roots.create_root(OWNER, SESSION, root_id=second, name="Second.md", kind="file")
        with legacy_companion_links():
            case.shares.invite(OWNER, SESSION, second, "ana@example.com", "editor", [IMAGE])
        other, = case.shares.my_invitations(ANA)
        case.shares.accept(ANA, SESSION, other.id)
    cursor = case.feed.page(ANA, 0).cursor

    case.shares.remove(OWNER, SESSION, LEAD, ANA)

    updates = []
    if external_supplier:
        assert {r.id for r in case.roots.list_roots(ANA, 7)} == {second, IMAGE, ATTACHMENT}
        updates = [("root.updated", IMAGE), ("root.updated", ATTACHMENT)]
        assert [(e.kind, e.root_id) for e in case.feed.page(ANA, cursor).events] == [
            ("root.removed", LEAD), *updates,
        ]
        assert case.rows("SELECT target_id FROM kick_outbox") == [(f"{ANA}:{LEAD}",)]
        case.shares.remove(OWNER, SESSION, second, ANA)

    assert case.roots.list_roots(ANA, 7) == []
    lost = [LEAD, IMAGE, ATTACHMENT] + ([second] if external_supplier else [])
    assert [(e.kind, e.root_id) for e in case.feed.page(ANA, cursor).events] == [
        ("root.removed", LEAD), *updates, *(("root.removed", root) for root in lost[1:]),
    ]
    assert case.rows("SELECT target_id FROM kick_outbox ORDER BY id") == [
        (f"{ANA}:{root}",) for root in lost
    ]
    assert case.rows(
        "SELECT target_id FROM audit_events WHERE action = 'share.removed' ORDER BY target_id"
    ) == case.rows("SELECT id FROM vault_shares WHERE user_id = ? ORDER BY id", (ANA,))


@pytest.mark.parametrize("hidden", [False, True])
def test_an_outside_companion_needs_a_visible_source_of_support(invitation_group_case, hidden):
    case = invitation_group_case
    case.invite(with_roots=[IMAGE])
    first, = case.shares.my_invitations(ANA)
    case.shares.accept(ANA, SESSION, first.id)
    with legacy_companion_links():
        case.shares.grant_companions(OWNER, SESSION, IMAGE, [ATTACHMENT])
    second = "15" * 16
    case.roots.create_root(OWNER, SESSION, root_id=second, name="Second.md", kind="file")
    case.shares.invite(OWNER, SESSION, second, "ana@example.com", "editor", [ATTACHMENT])
    other, = case.shares.my_invitations(ANA)
    case.shares.accept(ANA, SESSION, other.id)
    if hidden:
        # The image remains visible, but its own supplier is under a trashed folder.
        case.roots.trash_root(OWNER, SESSION, OUTER)

    case.shares.remove(OWNER, SESSION, second, ANA)

    assert case.rows(
        "SELECT vault_id, status FROM vault_shares WHERE vault_id IN (?, ?) ORDER BY vault_id",
        (IMAGE, ATTACHMENT),
    ) == [(IMAGE, "active"), (ATTACHMENT, "removed" if hidden else "active")]


def test_companion_audit_failure_rolls_back_the_whole_group(invitation_group_case, monkeypatch):
    case = invitation_group_case
    case.invite()
    invitation, = case.shares.my_invitations(ANA)
    case.shares.accept(ANA, SESSION, invitation.id)

    def snapshot():
        return {
            table: case.rows(f"SELECT * FROM {table} ORDER BY rowid")
            for table in (
                "vault_shares", "audit_events", "kick_outbox", "account_feed_events", "account_feed_state",
            )
        }

    before, published = snapshot(), list(case.notifier.account)
    real_audit_change = case.shares._audit_change
    audited = []

    def fail_on_second(conn, action, actor_id, session_id, share):
        real_audit_change(conn, action, actor_id, session_id, share)
        audited.append(share["vault_id"])
        if len(audited) == 2:
            raise RuntimeError("injected companion audit failure")

    monkeypatch.setattr(case.shares, "_audit_change", fail_on_second)
    with pytest.raises(RuntimeError, match="injected companion audit failure"):
        case.shares.remove(OWNER, SESSION, LEAD, ANA)
    assert audited == [LEAD, IMAGE]
    assert snapshot() == before
    assert case.notifier.account == published


@pytest.mark.parametrize("answer", ["accept", "decline"])
def test_answer_includes_a_trashed_companion_and_restores_it_answered(split_case, answer):
    c = split_case
    note = c.split(node=NOTE_ID, new=SPLIT_NOTE, intent=secrets.token_hex(16))
    image = c.split(node=B, new=SPLIT_IMAGE, intent=secrets.token_hex(16))
    assert note.status_code == 200 and image.status_code == 200
    image_mount = image.json()["parent"]["mount_node_id"]
    (recipient_session,), = c.rows(
        "SELECT id FROM device_sessions WHERE user_id = ?", (c.base.other_id,),
    )
    (email,), = c.rows("SELECT email FROM users WHERE id = ?", (c.base.other_id,))
    shares = c.app.share_service
    shares.invite(c.base.owner_id, c.session, SPLIT_NOTE, email, "editor", [SPLIT_IMAGE])
    # The owner deletes the embedded image before the recipient answers: its file root is batch-trashed.
    assert c.op("delete", image_mount).status == "ok"
    assert c.rows("SELECT deleted_at IS NOT NULL FROM vaults WHERE id = ?", (SPLIT_IMAGE,)) == [(1,)]
    invitation, = shares.my_invitations(c.base.other_id)
    assert (invitation.vault_id, invitation.companions) == (SPLIT_NOTE, [])
    events_before = c.rows("SELECT * FROM account_feed_events WHERE root_id = ?", (SPLIT_IMAGE,))
    kicks_before = c.rows("SELECT * FROM kick_outbox")

    if answer == "accept":
        assert shares.accept(c.base.other_id, recipient_session, invitation.id).id == SPLIT_NOTE
    else:
        shares.decline(c.base.other_id, recipient_session, invitation.id)

    statuses = {"accept": "active", "decline": "declined"}
    assert c.rows("SELECT vault_id, status FROM vault_shares ORDER BY vault_id") == sorted(
        [(SPLIT_NOTE, statuses[answer]), (SPLIT_IMAGE, statuses[answer])],
    )
    assert c.rows("SELECT id FROM vault_shares WHERE group_id = ? AND status = 'waiting'", (invitation.id,)) == []
    assert c.rows("SELECT * FROM account_feed_events WHERE root_id = ?", (SPLIT_IMAGE,)) == events_before
    assert c.rows("SELECT * FROM kick_outbox") == kicks_before
    assert SPLIT_IMAGE not in {root.id for root in c.app.root_service.list_roots(c.base.other_id, 7)}
    assert shares.my_invitations(c.base.other_id) == []
    # The same batch restores an already answered member, without an orphan invitation.
    assert c.op("restore", image_mount).status == "ok"
    assert c.rows("SELECT deleted_at, trash_batch FROM vaults WHERE id = ?", (SPLIT_IMAGE,)) == [(None, None)]
    assert c.rows("SELECT status, user_id FROM vault_shares WHERE vault_id = ?", (SPLIT_IMAGE,)) == [
        (statuses[answer], c.base.other_id),
    ]
    roots = {root.id: root for root in c.app.root_service.list_roots(c.base.other_id, 7)}
    if answer == "accept":
        assert roots[SPLIT_IMAGE].role == VaultRole.EDITOR
    else:
        assert SPLIT_IMAGE not in roots
        shares.invite(c.base.owner_id, c.session, SPLIT_IMAGE, email, "editor")
        reinvitation, = shares.my_invitations(c.base.other_id)
        assert reinvitation.vault_id == SPLIT_IMAGE


def test_accept_trashed_companion_preserves_a_higher_active_grant(invitation_group_case):
    case = invitation_group_case
    case.invite(with_roots=[IMAGE])
    invitation, = case.shares.my_invitations(ANA)
    active_id = make_share(case.database, IMAGE, ANA, "manager")
    case.roots.trash_root(OWNER, SESSION, IMAGE)
    events = case.rows("SELECT * FROM account_feed_events WHERE root_id = ?", (IMAGE,))
    kicks = case.rows("SELECT * FROM kick_outbox")
    notifications = list(case.notifier.account)

    case.shares.accept(ANA, SESSION, invitation.id)

    assert case.rows("SELECT id FROM vault_shares WHERE group_id = ? AND status = 'waiting'", (invitation.id,)) == []
    assert case.rows("SELECT * FROM account_feed_events WHERE root_id = ?", (IMAGE,)) == events
    assert case.rows("SELECT * FROM kick_outbox") == kicks
    # Only the visible lead's new access is notified, to the accepter and to the
    # owner's people view of the lead; the companion waits for restore.
    added = case.notifier.account[len(notifications):]
    assert [user for user, _ in added] == [ANA, OWNER]
    assert case.rows(
        "SELECT root_id FROM account_feed_events WHERE user_id = ? AND seq = ?", (OWNER, added[1][1]),
    ) == [(LEAD,)]
    assert case.rows("SELECT id, role FROM vault_shares WHERE vault_id = ? AND status = 'active'", (IMAGE,)) == [(active_id, "manager")]
    case.roots.restore_root(OWNER, SESSION, IMAGE)
    assert {root.id: root.role for root in case.roots.list_roots(ANA, 7)}[IMAGE] == VaultRole.MANAGER


@pytest.mark.parametrize("invalid", ["lead trashed", "different recipient"])
def test_group_answer_keeps_lead_visibility_and_recipient_gates(invitation_group_case, invalid):
    case = invitation_group_case
    case.invite(with_roots=[IMAGE])
    (companion_id,), = case.rows("SELECT id FROM vault_shares WHERE vault_id = ?", (IMAGE,))
    if invalid == "lead trashed":
        case.roots.trash_root(OWNER, SESSION, OUTER)
    else:
        with case.database.connect() as conn:
            conn.execute("UPDATE vault_shares SET email = 'ben@example.com' WHERE vault_id = ?", (IMAGE,))
    invitation_id = companion_id if invalid == "lead trashed" else case.shares.my_invitations(ANA)[0].id

    with pytest.raises(NotVisible):
        case.shares.decline(ANA, SESSION, invitation_id)

    assert case.rows("SELECT vault_id, status FROM vault_shares ORDER BY vault_id") == [(LEAD, "waiting"), (IMAGE, "waiting")]


@pytest.mark.parametrize("grouped", [False, True])
def test_accept_collision_retains_the_effective_lead_id(invitation_group_case, grouped):
    case = invitation_group_case
    case.invite()
    invitation, = case.shares.my_invitations(ANA)
    if grouped:
        # Another invitation grants the lead as a companion while its own invite waits.
        second = "15" * 16
        case.roots.create_root(OWNER, SESSION, root_id=second, name="Second.md", kind="file")
        case.shares.invite(OWNER, SESSION, second, "ana@example.com", "viewer")
        other, = [item for item in case.shares.my_invitations(ANA) if item.vault_id == second]
        case.shares.accept(ANA, SESSION, other.id)
        with legacy_companion_links():
            case.shares.grant_companions(OWNER, SESSION, second, [LEAD])
        (effective_id,), = case.rows(
            "SELECT id FROM vault_shares WHERE vault_id = ? AND status = 'active'", (LEAD,),
        )
    else:
        effective_id = make_share(case.database, LEAD, ANA, "viewer")
    independent_id = make_share(case.database, ATTACHMENT, ANA, "viewer")
    # The survivor already covers one selection. Accept must merge without duplicating it.
    with legacy_companion_links() if grouped else nullcontext():
        case.shares.grant_companions(OWNER, SESSION, LEAD, [ATTACHMENT])
    assert case.rows(
        "SELECT companion_share_id FROM companion_coverage WHERE lead_share_id = ?", (effective_id,),
    ) == [(independent_id,)]

    case.shares.accept(ANA, SESSION, invitation.id)

    assert [(lead, root) for lead, root in case.coverage() if root in (IMAGE, ATTACHMENT)] == [
        (effective_id, IMAGE), (effective_id, ATTACHMENT),
    ]
    assert case.rows(
        """SELECT id, role, grant_origin FROM vault_shares
           WHERE user_id = ? AND status = 'active' AND vault_id IN (?, ?) ORDER BY vault_id""",
        (ANA, LEAD, ATTACHMENT),
    ) == [(effective_id, "editor", "independent"), (independent_id, "editor", None)]
    assert case.uncovered(effective_id) == [IMAGE]
    if grouped:
        assert case.uncovered(other.id) == []

    case.shares.remove(OWNER, SESSION, LEAD, ANA)
    assert case.rows(
        "SELECT status FROM vault_shares WHERE user_id = ? AND vault_id = ?", (ANA, IMAGE),
    ) == [("removed",)]
    assert case.rows("SELECT status FROM vault_shares WHERE id = ?", (independent_id,)) == [("active",)]


def test_accepting_a_standalone_file_keeps_it_independent_when_the_note_is_removed(
    invitation_group_case,
):
    case = invitation_group_case
    case.invite(with_roots=[])
    note, = case.shares.my_invitations(ANA)
    case.shares.accept(ANA, SESSION, note.id)
    case.shares.invite(OWNER, SESSION, IMAGE, "ana@example.com", "viewer")
    standalone, = case.shares.my_invitations(ANA)
    case.shares.grant_companions(OWNER, SESSION, LEAD, [IMAGE])
    (survivor,), = case.rows(
        "SELECT id FROM vault_shares WHERE vault_id = ? AND user_id = ? AND status = 'active'",
        (IMAGE, ANA),
    )
    assert case.uncovered(note.id) == [IMAGE]

    case.shares.accept(ANA, SESSION, standalone.id)

    # The note still covers the file after the recipient accepts it independently.
    assert case.rows("SELECT * FROM companion_coverage") == [(note.id, survivor, "editor")]
    assert case.rows(
        """SELECT id, grant_origin, role FROM vault_shares
           WHERE vault_id = ? AND user_id = ? AND status = 'active'""", (IMAGE, ANA),
    ) == [(survivor, "independent", "editor")]
    assert case.uncovered(note.id) == []
    case.shares.remove(OWNER, SESSION, LEAD, ANA)
    assert case.rows(
        "SELECT id, vault_id, role FROM vault_shares WHERE user_id = ? AND status = 'active'", (ANA,),
    ) == [(survivor, IMAGE, "viewer")]


def _pending_image_offer(case, branch, *, offered="manager", initial="editor"):
    if branch == "group-member":
        second = "15" * 16
        case.roots.create_root(OWNER, SESSION, root_id=second, name="B.md", kind="file")
        case.shares.invite(OWNER, SESSION, second, "ana@example.com", offered, [IMAGE])
    else:
        selections = [ATTACHMENT] if branch == "group-lead" else []
        case.shares.invite(OWNER, SESSION, IMAGE, "ana@example.com", offered, selections)
    older, = case.shares.my_invitations(ANA)
    case.shares.invite(OWNER, SESSION, LEAD, "ana@example.com", initial)
    first, = [item for item in case.shares.my_invitations(ANA) if item.vault_id == LEAD]
    case.shares.accept(ANA, SESSION, first.id)
    with legacy_companion_links() if branch == "group-lead" else nullcontext():
        case.shares.grant_companions(OWNER, SESSION, LEAD, [IMAGE])
    return older


@pytest.mark.parametrize("branch", ["standalone", "group-lead", "group-member"])
def test_same_role_demotion_caps_an_older_manager_offer(invitation_group_case, branch):
    case = invitation_group_case
    older = _pending_image_offer(case, branch)
    viewer = "16" * 16
    case.roots.create_root(OWNER, SESSION, root_id=viewer, name="A.md", kind="file")
    with legacy_companion_links() if branch == "group-lead" else nullcontext():
        case.shares.invite(OWNER, SESSION, viewer, "ana@example.com", "viewer", [IMAGE])
    note, = [item for item in case.shares.my_invitations(ANA) if item.vault_id == viewer]
    case.shares.accept(ANA, SESSION, note.id)

    # The owner opened the editor roster before Ana left the temporary note.
    assert case.roles(ANA)[IMAGE] == "editor"
    case.shares.leave(ANA, SESSION, LEAD)
    assert case.roles(ANA)[IMAGE] == "viewer"
    case.shares.set_role(OWNER, SESSION, IMAGE, ANA, "viewer")
    case.shares.accept(ANA, SESSION, older.id)

    with pytest.raises(NotVisible):
        case.shares.invite(ANA, SESSION, IMAGE, "ben@example.com", "viewer")
    assert case.roles(ANA)[IMAGE] == "viewer"
    if branch == "group-lead":
        assert case.roles(ANA)[ATTACHMENT] == "viewer"
    case.shares.remove(OWNER, SESSION, older.vault_id, ANA)
    assert case.shares.my_invitations(BEN) == []
    assert IMAGE not in case.roles(BEN)
    assert case.feed.page(BEN, 0).events == []


@pytest.mark.parametrize("branch", ["standalone", "group-lead", "group-member"])
def test_same_role_promotion_survives_temporary_editor_loss(invitation_group_case, branch):
    case = invitation_group_case
    older = _pending_image_offer(case, branch, offered="viewer", initial="viewer")
    temporary = "16" * 16
    case.roots.create_root(OWNER, SESSION, root_id=temporary, name="Temp.md", kind="file")
    case.shares.invite(OWNER, SESSION, temporary, "ana@example.com", "editor")
    note, = [item for item in case.shares.my_invitations(ANA) if item.vault_id == temporary]
    assert case.roles(ANA)[IMAGE] == "viewer"
    case.shares.accept(ANA, SESSION, note.id)
    with legacy_companion_links() if branch == "group-lead" else nullcontext():
        case.shares.grant_companions(OWNER, SESSION, temporary, [IMAGE])
    assert case.roles(ANA)[IMAGE] == "editor"
    case.shares.set_role(OWNER, SESSION, IMAGE, ANA, "editor")
    case.shares.accept(ANA, SESSION, older.id)
    case.shares.remove(OWNER, SESSION, temporary, ANA)

    assert case.roles(ANA)[IMAGE] == "editor"
    if branch == "group-lead":
        assert case.roles(ANA)[ATTACHMENT] == "viewer"


@pytest.mark.parametrize("decision", ["viewer", "editor"])
def test_same_role_manager_decision_records_both_limits(invitation_group_case, decision):
    case = invitation_group_case
    case.shares.invite(OWNER, SESSION, IMAGE, "other-owner@example.com", "manager")
    direct, = case.shares.my_invitations(OTHER_OWNER)
    case.shares.accept(OTHER_OWNER, SESSION, direct.id)
    older = _pending_image_offer(case, "group-member", initial=decision)
    cursor = case.feed.page(ANA, 0).cursor
    case.shares.set_role(OTHER_OWNER, SESSION, IMAGE, ANA, decision)
    assert case.feed.page(ANA, cursor).events == []
    assert case.rows("SELECT action FROM audit_events WHERE action = 'share.role_changed'") == []
    assert case.rows(
        """SELECT status, independent_role FROM vault_shares
           WHERE vault_id = ? AND email = 'ana@example.com' ORDER BY status""", (IMAGE,),
    ) == [("active", decision), ("waiting", decision)]
    case.shares.remove(OWNER, SESSION, LEAD, ANA)
    case.shares.accept(ANA, SESSION, older.id)
    assert case.roles(ANA)[IMAGE] == decision


def test_same_role_promotion_after_editor_acceptance(invitation_group_case):
    case = invitation_group_case
    for note, role in ((LEAD, "viewer"), (ATTACHMENT, "editor")):
        case.shares.invite(OWNER, SESSION, note, "ana@example.com", role, [IMAGE])
        invitation, = case.shares.my_invitations(ANA)
        case.shares.accept(ANA, SESSION, invitation.id)
        assert case.roles(ANA)[IMAGE] == role
    case.shares.set_role(OWNER, SESSION, IMAGE, ANA, "editor")
    case.shares.remove(OWNER, SESSION, ATTACHMENT, ANA)
    assert case.roles(ANA)[IMAGE] == "editor"


@pytest.mark.parametrize("branch", ["standalone", "group-lead", "group-member"])
@pytest.mark.parametrize(
    ("offered", "initial", "decision", "contribution"),
    [
        ("manager", "viewer", "editor", "editor"),
        ("viewer", "viewer", "editor", "viewer"),
        ("manager", "editor", "viewer", "viewer"),
        ("manager", "viewer", None, "manager"),
    ],
    ids=["promotion", "promotion-above-offer", "demotion", "no-decision"],
)
def test_pending_offer_merge(invitation_group_case, branch, offered, initial, decision, contribution):
    case = invitation_group_case
    older = _pending_image_offer(case, branch, offered=offered, initial=initial)
    if decision:
        case.shares.set_role(OWNER, SESSION, IMAGE, ANA, decision)
    assert case.shares.my_invitations(ANA) == [older]

    case.shares.accept(ANA, SESSION, older.id)

    assert case.roles(ANA)[IMAGE] == (decision or offered)
    if branch == "group-member":
        assert case.rows(
            "SELECT role FROM companion_coverage WHERE lead_share_id = ?", (older.id,),
        ) == [(contribution,)]
        case.shares.remove(OWNER, SESSION, older.vault_id, ANA)
        assert case.roles(ANA)[IMAGE] == (decision or initial)
    elif branch == "group-lead":
        assert case.roles(ANA)[ATTACHMENT] == contribution
    case.shares.remove(OWNER, SESSION, LEAD, ANA)
    assert case.roles(ANA).get(IMAGE) == (None if branch == "group-member" else contribution)


@pytest.mark.parametrize("operation", ["grant_companions", "invite"])
@pytest.mark.parametrize(
    ("offered", "decision", "expected"),
    [("viewer", "editor", "editor"), ("manager", "viewer", "viewer"), ("manager", None, "manager")],
    ids=["promotion", "demotion", "no-decision"],
)
def test_immediate_offer_merge(invitation_group_case, operation, offered, decision, expected):
    case = invitation_group_case

    def add_image(note, role):
        case.shares.invite(OWNER, SESSION, note, "ana@example.com", role)
        invitation, = case.shares.my_invitations(ANA)
        case.shares.accept(ANA, SESSION, invitation.id)
        if operation == "grant_companions":
            case.shares.grant_companions(OWNER, SESSION, note, [IMAGE])
        else:
            case.shares.invite(OWNER, SESSION, note, "ana@example.com", role, [IMAGE])

    # These offers take effect at send time. Merge a second selection after
    # the decision, then recompute with each of the two suppliers gone.
    add_image(LEAD, offered)
    assert case.roles(ANA)[IMAGE] == offered
    if decision:
        case.shares.set_role(OWNER, SESSION, IMAGE, ANA, decision)
    add_image(ATTACHMENT, "viewer")
    assert case.roles(ANA)[IMAGE] == expected
    assert case.rows(
        """SELECT c.role FROM companion_coverage AS c
           JOIN vault_shares AS s ON s.id = c.lead_share_id WHERE s.vault_id = ?""", (ATTACHMENT,),
    ) == [("viewer",)]
    case.shares.remove(OWNER, SESSION, ATTACHMENT, ANA)
    assert case.roles(ANA)[IMAGE] == expected
    case.shares.remove(OWNER, SESSION, LEAD, ANA)
    assert case.roles(ANA) == {}


def test_older_group_member_cannot_restore_sharing_after_demotion(invitation_group_case):
    case = invitation_group_case
    older = _pending_image_offer(case, "group-member")
    case.shares.set_role(OWNER, SESSION, IMAGE, ANA, "viewer")

    def assert_sharing_refused():
        with pytest.raises(NotVisible):
            case.shares.invite(ANA, SESSION, IMAGE, "ben@example.com", "viewer")
        assert case.shares.my_invitations(BEN) == []
        assert IMAGE not in case.roles(BEN)
        assert case.roles(ANA)[IMAGE] == "viewer"

    assert_sharing_refused()
    cursor = case.feed.page(ANA, 0).cursor
    case.shares.accept(ANA, SESSION, older.id)
    assert_sharing_refused()
    assert case.roles(ANA)[older.vault_id] == "manager"
    assert all(e.root.role == "viewer" for e in case.feed.page(ANA, cursor).events if e.root_id == IMAGE)
    case.shares.remove(OWNER, SESSION, older.vault_id, ANA)
    assert_sharing_refused()
    assert case.rows(
        """SELECT grant_origin, independent_role FROM vault_shares
           WHERE vault_id = ? AND user_id = ? AND status = 'active'""", (IMAGE, ANA),
    ) == [("companion", "viewer")]
    assert case.feed.page(BEN, 0).events == []


@pytest.mark.parametrize("branch", ["standalone", "group-member"])
def test_pending_offer_merge_keeps_the_latest_cap_after_supplier_loss(invitation_group_case, branch):
    case = invitation_group_case
    older = _pending_image_offer(case, branch)
    case.shares.set_role(OWNER, SESSION, IMAGE, ANA, "viewer")
    case.shares.set_role(OWNER, SESSION, IMAGE, ANA, "editor")
    case.shares.remove(OWNER, SESSION, LEAD, ANA)
    assert IMAGE not in case.roles(ANA)

    case.shares.accept(ANA, SESSION, older.id)

    assert case.roles(ANA)[IMAGE] == "editor"
    if branch == "group-member":
        case.shares.remove(OWNER, SESSION, older.vault_id, ANA)
        assert IMAGE not in case.roles(ANA)


@pytest.mark.parametrize("branch", ["standalone", "group-member"])
def test_pending_offer_merge_respects_a_decision_saved_only_on_the_survivor(invitation_group_case, branch):
    case = invitation_group_case
    older = _pending_image_offer(case, branch)
    case.shares.set_role(OWNER, SESSION, IMAGE, ANA, "viewer")
    # Before F10 a role change was recorded only on the active membership.
    with case.database.connect() as conn:
        conn.execute("UPDATE vault_shares SET independent_role = NULL WHERE status = 'waiting'")

    case.shares.accept(ANA, SESSION, older.id)

    assert case.roles(ANA)[IMAGE] == "viewer"


def test_pending_offer_merge_limits_both_directions_before_remapping(invitation_group_case):
    case = invitation_group_case
    case.shares.invite(OWNER, SESSION, LEAD, "ana@example.com", "manager", [IMAGE])
    with legacy_companion_links():
        case.shares.invite(OWNER, SESSION, IMAGE, "ana@example.com", "manager", [ATTACHMENT])
    older, = case.shares.my_invitations(ANA)
    make_share(case.database, OUTER, ANA, "editor")
    with legacy_companion_links():
        case.shares.grant_companions(OWNER, SESSION, OUTER, [IMAGE])
    case.shares.set_role(OWNER, SESSION, IMAGE, ANA, "viewer")
    temporary = "15" * 16
    case.roots.create_root(OWNER, SESSION, root_id=temporary, name="Temp.md", kind="file")
    make_share(case.database, temporary, ANA, "manager")
    with legacy_companion_links():
        case.shares.grant_companions(OWNER, SESSION, temporary, [IMAGE])

    case.shares.accept(ANA, SESSION, older.id)

    assert case.roles(ANA)[IMAGE] == "manager"
    assert case.roles(ANA)[ATTACHMENT] == "viewer"
    case.shares.remove(OWNER, SESSION, temporary, ANA)
    assert case.roles(ANA)[IMAGE] == "viewer"
    assert case.roles(ANA)[ATTACHMENT] == "viewer"


def _pending_standalone_with_promoted_companion(case, offered, *, skipped=False):
    case.shares.invite(OWNER, SESSION, IMAGE, "ana@example.com", offered)
    standalone, = case.shares.my_invitations(ANA)
    if skipped:
        # This selection points at the waiting offer until acceptance.
        case.shares.invite(OWNER, SESSION, ATTACHMENT, "ana@example.com", "manager", [IMAGE])
        other, = [item for item in case.shares.my_invitations(ANA) if item.vault_id == ATTACHMENT]
        case.shares.accept(ANA, SESSION, other.id)
    case.shares.invite(OWNER, SESSION, LEAD, "ana@example.com", "viewer")
    note, = [item for item in case.shares.my_invitations(ANA) if item.vault_id == LEAD]
    case.shares.accept(ANA, SESSION, note.id)
    case.shares.grant_companions(OWNER, SESSION, LEAD, [IMAGE])
    case.shares.set_role(OWNER, SESSION, IMAGE, ANA, "editor")
    return standalone


def test_standalone_invitation_collision_probe(invitation_group_case):
    case = invitation_group_case
    standalone = _pending_standalone_with_promoted_companion(case, "viewer")
    accepted = case.shares.accept(ANA, SESSION, standalone.id)
    assert accepted.role is VaultRole.EDITOR
    (image_share, origin, saved), = case.rows(
        """SELECT id, grant_origin, independent_role FROM vault_shares
           WHERE vault_id = ? AND user_id = ? AND status = 'active'""", (IMAGE, ANA),
    )
    second = "15" * 16
    case.roots.create_root(OWNER, SESSION, root_id=second, name="Second.md", kind="file")
    case.shares.invite(OWNER, SESSION, second, "ana@example.com", "viewer", [IMAGE])
    other, = case.shares.my_invitations(ANA)
    case.shares.accept(ANA, SESSION, other.id)
    assert case.roles(ANA)[IMAGE] == "editor"
    cursor = case.feed.page(ANA, 0).cursor
    (kick,), = case.rows("SELECT coalesce(max(id), 0) FROM kick_outbox")
    (audit,), = case.rows("SELECT max(seq) FROM audit_events")

    case.shares.remove(OWNER, SESSION, second, ANA)

    assert case.roles(ANA) == {LEAD: "viewer", IMAGE: "editor"}
    assert (origin, saved) == ("companion", "editor")
    assert case.rows(
        "SELECT action FROM audit_events WHERE seq > ? AND target_id = ?", (audit, image_share),
    ) == []
    assert case.rows(
        "SELECT kind FROM kick_outbox WHERE id > ? AND target_id = ?", (kick, f"{ANA}:{IMAGE}"),
    ) == []
    assert [e for e in case.feed.page(ANA, cursor).events if e.root_id == IMAGE] == []
    image = next(r for r in case.roots.list_roots(ANA, 7) if r.id == IMAGE)
    assert image.lead_root_id == LEAD

    # The explicit promotion needs a supplier. Only the original viewer offer
    # survives independently once the last note goes away.
    case.shares.leave(ANA, SESSION, LEAD)
    assert case.roles(ANA) == {IMAGE: "viewer"}
    assert case.rows(
        "SELECT grant_origin, independent_role FROM vault_shares WHERE id = ?", (image_share,),
    ) == [("independent", "viewer")]
    events = [e for e in case.feed.page(ANA, cursor).events if e.root_id == IMAGE]
    assert [(e.kind, e.root.role, e.root.lead_root_id) for e in events] == [("root.updated", "viewer", None)]


@pytest.mark.parametrize("demote", [False, True])
def test_standalone_invitation_keeps_only_its_offer_through_a_cycle(invitation_group_case, demote):
    case = invitation_group_case
    standalone = _pending_standalone_with_promoted_companion(case, "viewer")
    with legacy_companion_links():
        case.shares.grant_companions(OWNER, SESSION, IMAGE, [ATTACHMENT])
        case.shares.grant_companions(OWNER, SESSION, ATTACHMENT, [IMAGE])
    # A temporary manager role at acceptance belongs to the other supplier.
    case.shares.invite(OWNER, SESSION, OUTER, "ana@example.com", "manager")
    other, = [item for item in case.shares.my_invitations(ANA) if item.vault_id == OUTER]
    case.shares.accept(ANA, SESSION, other.id)
    with legacy_companion_links():
        case.shares.grant_companions(OWNER, SESSION, OUTER, [IMAGE])
    assert case.shares.accept(ANA, SESSION, standalone.id).role is VaultRole.MANAGER
    if demote:
        case.shares.set_role(OWNER, SESSION, IMAGE, ANA, "viewer")
    case.shares.remove(OWNER, SESSION, OUTER, ANA)
    assert case.roles(ANA)[IMAGE] == ("viewer" if demote else "editor")

    case.shares.remove(OWNER, SESSION, LEAD, ANA)

    assert case.roles(ANA) == {IMAGE: "viewer", ATTACHMENT: "viewer"}
    case.shares.remove(OWNER, SESSION, IMAGE, ANA)
    assert case.roles(ANA) == {}


@pytest.mark.parametrize("explicit", [VaultRole.EDITOR, VaultRole.VIEWER])
def test_older_standalone_invitation_cannot_undo_a_newer_role_decision(invitation_group_case, explicit):
    case = invitation_group_case
    standalone = _pending_standalone_with_promoted_companion(case, "manager")
    if explicit is VaultRole.VIEWER:
        case.shares.set_role(OWNER, SESSION, IMAGE, ANA, "viewer")
    waiting, = case.shares.my_invitations(ANA)
    assert waiting.role is VaultRole.MANAGER

    accepted = case.shares.accept(ANA, SESSION, standalone.id)

    assert accepted.role is explicit
    case.shares.invite(OWNER, SESSION, ATTACHMENT, "ana@example.com", "manager", [IMAGE])
    other, = case.shares.my_invitations(ANA)
    case.shares.accept(ANA, SESSION, other.id)
    assert case.roles(ANA)[IMAGE] == "manager"
    case.shares.remove(OWNER, SESSION, ATTACHMENT, ANA)
    assert case.roles(ANA)[IMAGE] == explicit
    case.shares.remove(OWNER, SESSION, LEAD, ANA)
    assert case.roles(ANA) == {IMAGE: explicit}


def test_standalone_invitation_merge_caps_skipped_selections_at_the_newer_role(invitation_group_case):
    case = invitation_group_case
    standalone = _pending_standalone_with_promoted_companion(case, "manager", skipped=True)
    case.shares.set_role(OWNER, SESSION, IMAGE, ANA, "viewer")
    temporary = "15" * 16
    case.roots.create_root(OWNER, SESSION, root_id=temporary, name="Temp.md", kind="file")
    case.shares.invite(OWNER, SESSION, temporary, "ana@example.com", "manager")
    note, = [item for item in case.shares.my_invitations(ANA) if item.vault_id == temporary]
    case.shares.accept(ANA, SESSION, note.id)
    case.shares.grant_companions(OWNER, SESSION, temporary, [IMAGE])
    assert case.shares.accept(ANA, SESSION, standalone.id).role is VaultRole.MANAGER

    case.shares.remove(OWNER, SESSION, temporary, ANA)

    assert case.roles(ANA)[IMAGE] == "viewer"


def test_accepting_a_standalone_file_preserves_its_existing_companion(invitation_group_case):
    case = invitation_group_case
    case.invite(with_roots=[])
    note, = case.shares.my_invitations(ANA)
    case.shares.accept(ANA, SESSION, note.id)
    case.shares.invite(OWNER, SESSION, IMAGE, "ana@example.com", "viewer")
    standalone, = case.shares.my_invitations(ANA)
    case.shares.grant_companions(OWNER, SESSION, LEAD, [IMAGE])
    with legacy_companion_links():
        case.shares.grant_companions(OWNER, SESSION, IMAGE, [ATTACHMENT])
    (survivor,), = case.rows(
        "SELECT id FROM vault_shares WHERE vault_id = ? AND user_id = ? AND status = 'active'",
        (IMAGE, ANA),
    )

    case.shares.accept(ANA, SESSION, standalone.id)

    assert case.coverage() == [
        (note.id, IMAGE), (survivor, ATTACHMENT),
    ]
    assert case.uncovered(survivor) == [ATTACHMENT]
    assert case.uncovered(note.id) == []
    case.shares.remove(OWNER, SESSION, LEAD, ANA)
    assert {root.id for root in case.roots.list_roots(ANA, 7)} == {IMAGE, ATTACHMENT}
    case.shares.remove(OWNER, SESSION, IMAGE, ANA)
    assert case.roots.list_roots(ANA, 7) == []


def test_accepting_a_colliding_companion_does_not_make_it_independent(invitation_group_case):
    case = invitation_group_case
    case.invite(with_roots=[IMAGE])
    invitation, = case.shares.my_invitations(ANA)
    (member,), = case.rows("SELECT id FROM vault_shares WHERE vault_id = ?", (IMAGE,))
    other = make_share(case.database, ATTACHMENT, ANA, "viewer")
    case.shares.grant_companions(OWNER, SESSION, ATTACHMENT, [IMAGE])

    # Answering via the member accepts the whole invitation, whose lead is LEAD.
    case.shares.accept(ANA, SESSION, member)

    assert case.uncovered(invitation.id) == []
    assert case.uncovered(other) == []
    case.shares.remove(OWNER, SESSION, ATTACHMENT, ANA)
    assert case.uncovered(invitation.id) == [IMAGE]
    case.shares.remove(OWNER, SESSION, LEAD, ANA)
    assert case.roots.list_roots(ANA, 7) == []


@pytest.mark.parametrize("first", [LEAD, IMAGE], ids=["lead-first", "member-first"])
def test_overlapping_selections_follow_both_survivors_when_the_lead_collides(
    invitation_group_case, first,
):
    case = invitation_group_case
    case.shares.invite(OWNER, SESSION, IMAGE, "ana@example.com", "viewer")
    direct, = case.shares.my_invitations(ANA)
    case.shares.accept(ANA, SESSION, direct.id)
    case.invite(with_roots=[IMAGE, ATTACHMENT])
    with legacy_companion_links():
        case.shares.invite(OWNER, SESSION, IMAGE, "ana@example.com", "editor", [ATTACHMENT])
    invitation, = case.shares.my_invitations(ANA)
    survivor = make_share(case.database, LEAD, ANA, "viewer")

    case.shares.accept(ANA, SESSION, invitation.id)

    assert sorted(case.coverage()) == sorted([
        (survivor, IMAGE), (survivor, ATTACHMENT), (direct.id, ATTACHMENT),
    ])
    assert case.uncovered(survivor) == []
    assert case.uncovered(direct.id) == []
    case.shares.remove(OWNER, SESSION, first, ANA)
    ended, last = (survivor, direct.id) if first == LEAD else (direct.id, survivor)
    assert case.uncovered(ended) == []
    assert case.uncovered(last) == [ATTACHMENT]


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


def test_a_companion_keeps_its_first_lead(invitation_group_case):
    case = invitation_group_case
    second_lead = "15" * 16
    case.roots.create_root(OWNER, SESSION, root_id=second_lead, name="Second.md", kind="file")
    case.invite(with_roots=[IMAGE])
    first = case.rows("SELECT root_id, lead_root_id, created_at FROM companions")
    assert first == [(IMAGE, LEAD, first[0][2])]
    case.clock.advance(60)

    case.shares.invite(OWNER, SESSION, second_lead, "ben@example.com", "editor", [IMAGE])

    assert case.rows("SELECT root_id, lead_root_id, created_at FROM companions") == first
    invitation, = case.shares.my_invitations(ANA)
    case.shares.accept(ANA, SESSION, invitation.id)
    roots = {root.id: root for root in case.roots.list_roots(ANA, 7)}
    assert roots[IMAGE].lead_root_id == LEAD


def test_same_recipient_second_lead_records_coverage_when_the_image_is_already_held(
    invitation_group_case,
):
    case = invitation_group_case
    case.invite(with_roots=[IMAGE])
    first_id = case.shares.my_invitations(ANA)[0].id
    case.shares.accept(ANA, SESSION, first_id)
    second_lead = "15" * 16
    case.roots.create_root(OWNER, SESSION, root_id=second_lead, name="Second.md", kind="file")
    case.shares.invite(OWNER, SESSION, second_lead, "ana@example.com", "editor", [IMAGE])
    second_id = case.shares.my_invitations(ANA)[0].id
    case.shares.accept(ANA, SESSION, second_id)

    assert case.coverage() == sorted([(first_id, IMAGE), (second_id, IMAGE)])
    assert case.rows(
        "SELECT count(*) FROM vault_shares WHERE user_id=? AND vault_id=? AND status='active'",
        (ANA, IMAGE),
    ) == [(1,)]
    assert case.rows("SELECT lead_root_id FROM companions WHERE root_id=?", (IMAGE,)) == [(LEAD,)]
    assert case.uncovered(first_id) == []
    assert case.uncovered(second_id) == []
    case.roots.trash_root(OWNER, SESSION, OUTER)
    assert case.uncovered(second_id) == [IMAGE]
    case.roots.restore_root(OWNER, SESSION, OUTER)
    assert case.uncovered(second_id) == []
    case.shares.remove(OWNER, SESSION, LEAD, ANA)
    assert case.uncovered(second_id) == [IMAGE]


@pytest.mark.parametrize("original_first", [True, False])
def test_second_note_keeps_the_image_until_the_last_covering_grant_ends(
    invitation_group_case, original_first,
):
    case = invitation_group_case
    case.invite(with_roots=[IMAGE])
    invitation, = case.shares.my_invitations(ANA)
    case.shares.accept(ANA, SESSION, invitation.id)
    second = "15" * 16
    case.roots.create_root(OWNER, SESSION, root_id=second, name="Second.md", kind="file")
    case.shares.invite(OWNER, SESSION, second, "ana@example.com", "editor", [IMAGE])
    other, = case.shares.my_invitations(ANA)
    case.shares.accept(ANA, SESSION, other.id)
    first, last = (LEAD, second) if original_first else (second, LEAD)
    (image_share,), = case.rows("SELECT id FROM vault_shares WHERE vault_id = ?", (IMAGE,))
    cursor = case.feed.page(ANA, 0).cursor

    def image_changes():
        kicks = case.rows("SELECT id FROM kick_outbox WHERE target_id = ?", (f"{ANA}:{IMAGE}",))
        audits = case.rows(
            "SELECT seq FROM audit_events WHERE action = 'share.removed' AND target_id = ?", (image_share,),
        )
        events = [e.kind for e in case.feed.page(ANA, cursor).events if e.root_id == IMAGE]
        return len(kicks), len(audits), events

    case.shares.remove(OWNER, SESSION, first, ANA)
    assert case.rows("SELECT status FROM vault_shares WHERE id = ?", (image_share,)) == [("active",)]
    updates = ["root.updated"] if original_first else []
    assert image_changes() == (0, 0, updates)
    roots = {root.id: root for root in case.roots.list_roots(ANA, 7)}
    assert roots[IMAGE].lead_root_id == last

    case.shares.remove(OWNER, SESSION, last, ANA)
    assert case.rows("SELECT status FROM vault_shares WHERE id = ?", (image_share,)) == [("removed",)]
    assert image_changes() == (1, 1, [*updates, "root.removed"])
    assert case.roots.list_roots(ANA, 7) == []


@pytest.mark.parametrize("status", ["waiting", "declined", "expired"])
def test_ending_a_note_ignores_inactive_suppliers_and_unrelated_grants(invitation_group_case, status):
    case = invitation_group_case
    case.invite(with_roots=[IMAGE])
    invitation, = case.shares.my_invitations(ANA)
    case.shares.accept(ANA, SESSION, invitation.id)
    case.invite(recipient="ben@example.com", with_roots=[IMAGE])
    ben, = case.shares.my_invitations(BEN)
    case.shares.accept(BEN, SESSION, ben.id)
    second = "15" * 16
    case.roots.create_root(OWNER, SESSION, root_id=second, name="Second.md", kind="file")
    case.shares.invite(OWNER, SESSION, second, "ana@example.com", "editor", [ATTACHMENT])
    other, = case.shares.my_invitations(ANA)
    case.shares.accept(ANA, SESSION, other.id)
    make_share(case.database, FOREIGN, ANA, "viewer")
    case.shares.invite(OWNER, SESSION, OUTER, "ana@example.com", "editor", [IMAGE])
    pending, = case.shares.my_invitations(ANA)
    if status == "declined":
        case.shares.decline(ANA, SESSION, pending.id)
    elif status == "expired":
        case.clock.advance(30 * 24 * 60 * 60)
        assert case.shares.expire(case.clock.now()) == 1

    case.shares.remove(OWNER, SESSION, LEAD, ANA)

    assert case.rows("SELECT status FROM vault_shares WHERE id = ?", (pending.id,)) == [(status,)]
    assert case.rows(
        "SELECT vault_id, status FROM vault_shares WHERE user_id=? AND vault_id=?", (ANA, IMAGE),
    ) == [(IMAGE, "removed")]
    assert {root.id for root in case.roots.list_roots(ANA, 7)} == {second, ATTACHMENT, FOREIGN}
    assert {root.id for root in case.roots.list_roots(BEN, 7)} == {LEAD, IMAGE}


def test_recipient_projection_uses_a_visible_covering_lead(invitation_group_case):
    case = invitation_group_case
    case.invite(recipient="ben@example.com", with_roots=[IMAGE])
    ben, = case.shares.my_invitations(BEN)
    case.shares.accept(BEN, SESSION, ben.id)
    second = "15" * 16
    case.roots.create_root(OWNER, SESSION, root_id=second, name="Second.md", kind="file")
    case.shares.invite(OWNER, SESSION, second, "ana@example.com", "editor", [IMAGE])
    ana, = case.shares.my_invitations(ANA)
    case.shares.accept(ANA, SESSION, ana.id)

    def projected_lead(user_id):
        return next(root.lead_root_id for root in case.roots.list_roots(user_id, 7) if root.id == IMAGE)

    assert projected_lead(BEN) == LEAD
    assert projected_lead(ANA) == second
    # Even if Ana later accepts Ben's lead, prefer her original supplier while it covers the image.
    case.invite(with_roots=[IMAGE])
    later, = case.shares.my_invitations(ANA)
    case.shares.accept(ANA, SESSION, later.id)
    assert projected_lead(ANA) == second
    case.roots.trash_root(OWNER, SESSION, second)
    assert projected_lead(ANA) == LEAD
    case.roots.trash_root(OWNER, SESSION, OUTER)
    assert projected_lead(ANA) is None
    assert projected_lead(BEN) is None


def test_waiting_declined_and_other_recipient_coverage_is_not_active(invitation_group_case):
    case = invitation_group_case
    case.shares.invite(OWNER, SESSION, ATTACHMENT, "ana@example.com", "editor", [IMAGE])
    active, = case.shares.my_invitations(ANA)
    case.shares.accept(ANA, SESSION, active.id)
    case.invite(with_roots=[IMAGE])
    invitation, = case.shares.my_invitations(ANA)
    case.invite(recipient="ben@example.com", with_roots=[IMAGE])
    ben, = case.shares.my_invitations(BEN)
    case.shares.accept(BEN, SESSION, ben.id)

    assert case.coverage() == sorted([
        (active.id, IMAGE), (invitation.id, IMAGE), (ben.id, IMAGE),
    ])
    assert case.uncovered(invitation.id) == []
    assert case.uncovered(active.id) == [IMAGE]
    case.shares.decline(ANA, SESSION, invitation.id)
    assert case.uncovered(invitation.id) == []
    assert case.uncovered(active.id) == [IMAGE]
    assert case.uncovered(ben.id) == [IMAGE]


def test_old_clients_do_not_list_invitations_to_nested_roots(invitation_group_case):
    case = invitation_group_case
    case.invite()  # LEAD is nested under OUTER
    case.shares.invite(OWNER, SESSION, OUTER, "ana@example.com", "viewer")

    assert {item.vault_id for item in case.shares.my_invitations(ANA, 7)} == {LEAD, OUTER}
    old, = case.shares.my_invitations(ANA, 6)
    assert (old.vault_id, old.companions) == (OUTER, [])


def test_old_clients_do_not_list_invitations_to_nested_roots_on_the_route(split_case):
    c = split_case
    assert c.split().status_code == 200
    (email,), = c.rows("SELECT email FROM users WHERE id = ?", (c.base.other_id,))
    c.app.share_service.invite(c.base.owner_id, c.session, N, email, "viewer")
    headers = _auth(c.base.other_token)
    listed = {
        revision: c.base.client.get(
            "/v2/invitations",
            headers=headers if revision is None else {**headers, "X-Akashic-Client-Revision": revision},
        )
        for revision in (None, "6", "7")
    }
    assert {revision: response.status_code for revision, response in listed.items()} == {None: 200, "6": 200, "7": 200}
    assert [item["vault_id"] for item in listed["7"].json()["invitations"]] == [N]
    assert listed[None].json() == listed["6"].json() == {"invitations": []}


def test_an_invitation_under_a_trashed_ancestor_is_hidden_until_restored(invitation_group_case):
    case = invitation_group_case
    case.invite()
    invitation, = case.shares.my_invitations(ANA)
    case.roots.trash_root(OWNER, SESSION, OUTER)

    assert case.shares.my_invitations(ANA) == []
    with pytest.raises(NotVisible):
        case.shares.accept(ANA, SESSION, invitation.id)
    assert {status for (status,) in case.rows("SELECT status FROM vault_shares")} == {"waiting"}

    case.roots.restore_root(OWNER, SESSION, OUTER)
    assert [item.id for item in case.shares.my_invitations(ANA)] == [invitation.id]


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


@pytest.mark.parametrize("operation", ["remove", "leave"])
@pytest.mark.parametrize("other_path", [False, True])
def test_withdrawing_an_intermediate_invitation_reconciles_its_dependents(
    invitation_group_case, operation, other_path,
):
    case = invitation_group_case
    case.invite(with_roots=[IMAGE])
    with legacy_companion_links():
        case.shares.invite(OWNER, SESSION, IMAGE, "ana@example.com", "editor", [ATTACHMENT])
    if other_path:
        case.invite(with_roots=[ATTACHMENT])
    (middle,), = case.rows("SELECT id FROM vault_shares WHERE vault_id = ?", (IMAGE,))
    case.shares.withdraw(OWNER, SESSION, IMAGE, middle)
    invitation, = case.shares.my_invitations(ANA)
    listed = [item.root_id for item in invitation.companions]
    case.shares.accept(ANA, SESSION, invitation.id)
    active = {r.id for r in case.roots.list_roots(ANA, 7)}

    if operation == "remove":
        case.shares.remove(OWNER, SESSION, LEAD, ANA)
    else:
        case.shares.leave(ANA, SESSION, LEAD)

    assert case.roots.list_roots(ANA, 7) == []
    assert listed == ([ATTACHMENT] if other_path else [])
    assert active == ({LEAD, ATTACHMENT} if other_path else {LEAD})
    assert case.rows(
        "SELECT count(*) FROM audit_events WHERE action = 'share.withdrawn'"
    ) == [(1 if other_path else 2,)]


def test_withdrawal_keeps_only_the_role_backed_by_an_active_outside_selection(invitation_group_case):
    case = invitation_group_case
    case.invite(with_roots=[IMAGE])
    with legacy_companion_links():
        case.shares.invite(OWNER, SESSION, IMAGE, "ana@example.com", "editor", [ATTACHMENT])
    make_share(case.database, OUTER, ANA, "viewer")
    case.shares.invite(OWNER, SESSION, OUTER, "ana@example.com", "viewer", [ATTACHMENT])
    (middle,), = case.rows("SELECT id FROM vault_shares WHERE vault_id = ?", (IMAGE,))
    case.shares.withdraw(OWNER, SESSION, IMAGE, middle)
    invitation, = case.shares.my_invitations(ANA)
    assert [item.root_id for item in invitation.companions] == [ATTACHMENT]
    case.shares.accept(ANA, SESSION, invitation.id)
    case.shares.leave(ANA, SESSION, LEAD)

    assert {r.id: r.role for r in case.roots.list_roots(ANA, 7)} == {
        LEAD: "viewer", OUTER: "viewer", ATTACHMENT: "viewer",
    }
    case.shares.leave(ANA, SESSION, OUTER)
    assert case.roots.list_roots(ANA, 7) == []


def test_accept_excludes_an_already_disconnected_waiting_cycle(invitation_group_case):
    case = invitation_group_case
    case.invite(with_roots=[IMAGE])
    with legacy_companion_links():
        case.shares.invite(OWNER, SESSION, IMAGE, "ana@example.com", "editor", [ATTACHMENT])
        case.shares.invite(OWNER, SESSION, ATTACHMENT, "ana@example.com", "editor", [IMAGE])
    invitation, = case.shares.my_invitations(ANA)
    # Simulate a group already missing the path through its intermediate member.
    with case.database.connect() as conn:
        conn.execute("DELETE FROM companion_coverage WHERE lead_share_id = ?", (invitation.id,))

    case.shares.accept(ANA, SESSION, invitation.id)

    assert [root.id for root in case.roots.list_roots(ANA, 7)] == [LEAD]
    assert case.rows("SELECT count(*) FROM vault_shares WHERE status = 'withdrawn'") == [(2,)]


@pytest.mark.parametrize("link", ["placement-only", "waiting", "active"])
def test_file_companion_cannot_lead_with_only_one_record_of_the_link(invitation_group_case, link):
    case = invitation_group_case
    if link == "placement-only":
        case.shares.grant_companions(OWNER, SESSION, LEAD, [IMAGE])
        assert not case.coverage()
    else:
        # An already held file is covered without recording a placement.
        make_share(case.database, IMAGE, ANA, "editor")
        case.invite(with_roots=[IMAGE])
        invitation, = case.shares.my_invitations(ANA)
        if link == "active":
            case.shares.accept(ANA, SESSION, invitation.id)
        assert case.coverage() == [(invitation.id, IMAGE)]
        assert case.rows("SELECT * FROM companions") == []

    with pytest.raises(NotVisible):
        case.shares.grant_companions(OWNER, SESSION, IMAGE, [ATTACHMENT])
    assert ATTACHMENT not in case.roles(ANA)


@pytest.mark.parametrize("waiting", [False, True])
def test_file_companion_chain_cannot_be_built_in_reverse(invitation_group_case, waiting):
    case = invitation_group_case
    make_share(case.database, LEAD, ANA, "manager")
    if waiting:
        # Force a skipped selection so only the waiting coverage proves the link.
        make_share(case.database, ATTACHMENT, ANA, "viewer")
        case.shares.invite(OWNER, SESSION, IMAGE, "ana@example.com", "viewer", [ATTACHMENT])
        assert case.rows("SELECT * FROM companions") == []
    else:
        case.shares.invite(OWNER, SESSION, IMAGE, "ana@example.com", "viewer")
        direct, = case.shares.my_invitations(ANA)
        case.shares.accept(ANA, SESSION, direct.id)
        case.shares.grant_companions(OWNER, SESSION, IMAGE, [ATTACHMENT])
    # Otherwise the listing resolves ATTACHMENT through IMAGE, even though
    # IMAGE would lose write access on Leave of LEAD.
    before = case.coverage()
    assert len(before) == 1
    with pytest.raises(NotVisible):
        case.shares.grant_companions(OWNER, SESSION, LEAD, [IMAGE])
    assert case.coverage() == before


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
           WHERE user_id <> ? ORDER BY user_id, root_id""", (OWNER,),
    ) == [
        (EDITOR, IMAGE, "root.added"),
        (EDITOR, ATTACHMENT, "root.added"),
        (VIEWER, IMAGE, "root.added"),
        (VIEWER, ATTACHMENT, "root.added"),
    ]
    assert case.rows(
        "SELECT root_id, kind FROM account_feed_events WHERE user_id = ? ORDER BY root_id", (OWNER,),
    ) == [(IMAGE, "root.updated"), (ATTACHMENT, "root.updated")]
    assert sorted(user for user, _ in case.notifier.account) == sorted([EDITOR] * 2 + [VIEWER] * 2 + [OWNER] * 2)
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
           WHERE user_id <> ? ORDER BY user_id, root_id""", (OWNER,),
    ) == [
        (EDITOR, IMAGE, "root.updated"),
        (EDITOR, ATTACHMENT, "root.added"),
        # The viewer keeps manager on the image; its people view refreshes for the editor's raise.
        (VIEWER, IMAGE, "root.updated"),
        (VIEWER, ATTACHMENT, "root.added"),
    ]
    assert case.rows(
        "SELECT root_id, kind FROM account_feed_events WHERE user_id = ? ORDER BY root_id", (OWNER,),
    ) == [(IMAGE, "root.updated"), (ATTACHMENT, "root.updated")]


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
