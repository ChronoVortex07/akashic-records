"""Upgrade the invitation groups produced by 0.7.0-beta.3 on schema 9."""

import pytest

from knowledge_api.clock import format_utc
from knowledge_api.db import Database
from knowledge_api.sync.policy import NotVisible
from tests.test_sync_invitation_groups import (
    ANA, ATTACHMENT, BEN, IMAGE, LEAD, OWNER, SESSION, invitation_group_case,
)

SECOND = "15" * 16
ANA_EMAIL = "ana@example.com"
BEN_EMAIL = "ben@example.com"


@pytest.fixture
def database(tmp_path, monkeypatch):
    db = Database(tmp_path / "schema9.db")
    with monkeypatch.context() as patch:
        patch.setattr(db, "_migrations", lambda: [(n, path) for n, path in Database._migrations() if n <= 9])
        assert db.migrate() == 9
    return db


def _beta3_group(supplier, decisions, pending_for, image_status):
    # The tagged service stored only each item's last role. Distinct sequences
    # of set_role calls after sending B can leave identical schema 9 rows.
    roles = {LEAD: supplier, IMAGE: supplier}
    roles.update(decisions)
    rows = [
        ("a", "a", LEAD, ANA, "active", roles[LEAD], ANA_EMAIL),
        ("ai", "a", IMAGE, ANA, image_status, roles[IMAGE], ANA_EMAIL),
    ]
    if pending_for:
        rows.extend([
            ("b", "b", SECOND, None, "waiting", "manager", pending_for),
            ("bi", "b", IMAGE, None, "waiting", "manager", pending_for),
        ])
    return rows


def _insert_shares(case, rows):
    now = format_utc(case.clock.now())
    with case.database.connect() as conn:
        conn.executemany(
            """INSERT INTO vault_shares
               (id, group_id, vault_id, user_id, status, role, email, invited_by,
                created_at, updated_at, expires_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
                       strftime('%Y-%m-%dT%H:%M:%SZ', ?, '+30 days'))""",
            [(*row, OWNER, now, now, now) for row in rows],
        )


@pytest.fixture
def beta3_case(invitation_group_case):
    case = invitation_group_case
    case.roots.create_root(OWNER, SESSION, root_id=SECOND, name="B.md", kind="file")

    def upgrade(supplier, decisions=(), *, pending_for=None, image_status="active"):
        _insert_shares(case, _beta3_group(supplier, decisions, pending_for, image_status))
        with case.database.connect() as conn:
            conn.execute("INSERT INTO companions VALUES (?, ?, ?)", (IMAGE, LEAD, format_utc(case.clock.now())))
        assert case.database.migrate() == 10
        return case

    return upgrade


def _assert_manager_offer_withdrawn(case, *, image_role=None):
    # A client can still hold either pre-upgrade id even after the inbox clears.
    offers = case.rows(
        """SELECT id, status FROM vault_shares
           WHERE group_id = (SELECT id FROM vault_shares WHERE vault_id = ?)
           ORDER BY id <> group_id""", (SECOND,),
    )
    assert len(offers) == 2
    for invitation_id, status in offers:
        with pytest.raises(NotVisible):
            case.shares.accept(ANA, SESSION, invitation_id)
        assert status == "withdrawn"
    assert case.shares.my_invitations(ANA) == []
    roles = case.roles(ANA)
    assert SECOND not in roles
    assert roles.get(IMAGE) == image_role
    with pytest.raises(NotVisible):
        case.shares.invite(ANA, SESSION, IMAGE, BEN_EMAIL, "viewer")
    assert case.shares.my_invitations(BEN) == []
    assert IMAGE not in case.roles(BEN)
    assert case.feed.page(BEN, 0).events == []


def test_upgrade_preserves_demotion_against_pending_manager(beta3_case):
    case = beta3_case("editor", [(IMAGE, "viewer")], pending_for=ANA_EMAIL)
    assert case.rows(
        "SELECT role, independent_role FROM vault_shares WHERE vault_id = ? AND status = 'withdrawn'", (IMAGE,),
    ) == [("manager", "viewer")]
    _assert_manager_offer_withdrawn(case, image_role="viewer")
    assert case.rows(
        "SELECT independent_role FROM vault_shares WHERE vault_id = ? AND status = 'active'", (IMAGE,),
    ) == [("viewer",)]


def test_upgrade_survivor_ends_before_answer(beta3_case):
    case = beta3_case("editor", [(IMAGE, "viewer")], pending_for=ANA_EMAIL)
    assert case.roles(ANA)[IMAGE] == "viewer"
    case.shares.leave(ANA, SESSION, LEAD)
    assert IMAGE not in case.roles(ANA)
    _assert_manager_offer_withdrawn(case)


@pytest.mark.parametrize("decision", ["editor", None])
def test_upgrade_pending_offer_after_supplier_removal(beta3_case, decision):
    decisions = [(IMAGE, decision)] if decision else []
    case = beta3_case("viewer", decisions, pending_for=ANA_EMAIL)
    case.shares.remove(OWNER, SESSION, LEAD, ANA)
    assert IMAGE not in case.roles(ANA)
    assert case.rows(
        "SELECT independent_role FROM vault_shares WHERE vault_id = ? AND status = 'withdrawn'", (IMAGE,),
    ) == [(decision,)]
    _assert_manager_offer_withdrawn(case)


@pytest.mark.parametrize(("supplier", "decisions", "image_status"), [
    pytest.param("editor", [(IMAGE, "viewer")], "left", id="leave-image"),
    pytest.param("editor", [(IMAGE, "viewer")], "removed", id="remove-image"),
    pytest.param("editor", [(IMAGE, "viewer"), (LEAD, "viewer")], "active", id="demote-both"),
    pytest.param("viewer", [(IMAGE, "editor"), (IMAGE, "viewer")], "active", id="undo-promotion"),
    pytest.param("viewer", [(IMAGE, "viewer")], "active", id="repeat-viewer"),
])
def test_upgrade_withdraws_ambiguous_offer(beta3_case, supplier, decisions, image_status):
    case = beta3_case(supplier, decisions, pending_for=ANA_EMAIL, image_status=image_status)
    if image_status == "active":
        assert case.roles(ANA)[IMAGE] == "viewer"
        case.shares.leave(ANA, SESSION, LEAD)
    assert IMAGE not in case.roles(ANA)
    _assert_manager_offer_withdrawn(case)


def test_upgrade_keeps_group_for_fresh_grantee(beta3_case):
    case = beta3_case("editor", pending_for=BEN_EMAIL)
    offer, = case.shares.my_invitations(BEN)
    assert offer.vault_id == SECOND
    assert [item.root_id for item in offer.companions] == [IMAGE]
    case.shares.accept(BEN, SESSION, offer.id)
    assert case.roles(BEN) == {SECOND: "manager", IMAGE: "manager"}
    assert case.roles(ANA)[IMAGE] == "editor"


@pytest.mark.parametrize(("status", "user_id"), [
    ("declined", ANA), ("expired", None), ("withdrawn", None),
])
def test_upgrade_withdraws_whole_group_on_lead_history(invitation_group_case, status, user_id):
    case = invitation_group_case
    _insert_shares(case, [
        ("old", "old", LEAD, user_id, status, "viewer", ANA_EMAIL),
        ("a", "a", LEAD, None, "waiting", "editor", ANA_EMAIL),
        ("ai", "a", IMAGE, None, "waiting", "editor", ANA_EMAIL),
        ("other", None, ATTACHMENT, None, "waiting", "viewer", ANA_EMAIL),
    ])
    assert case.database.migrate() == 10
    assert dict(case.rows("SELECT id, status FROM vault_shares")) == {
        "old": status, "a": "withdrawn", "ai": "withdrawn", "other": "waiting",
    }
    other, = case.shares.my_invitations(ANA)
    case.shares.accept(ANA, SESSION, other.id)
    assert case.roles(ANA) == {ATTACHMENT: "viewer"}

    # The upgrade runs only once. The owner can send a new invitation.
    case.shares.invite(OWNER, SESSION, LEAD, ANA_EMAIL, "viewer", [IMAGE])
    replacement, = case.shares.my_invitations(ANA)
    assert replacement.id != "a"
    assert case.database.migrate() == 10
    case.shares.accept(ANA, SESSION, replacement.id)
    assert case.roles(ANA)[IMAGE] == "viewer"


def test_upgrade_matches_legacy_standalone_by_current_grantee(invitation_group_case):
    case = invitation_group_case
    _insert_shares(case, [
        ("old", None, IMAGE, ANA, "left", "editor", BEN_EMAIL),
        ("ana", None, IMAGE, None, "waiting", "manager", ANA_EMAIL),
        ("ben", None, IMAGE, None, "waiting", "viewer", BEN_EMAIL),
    ])
    assert case.database.migrate() == 10
    assert dict(case.rows("SELECT id, status FROM vault_shares")) == {
        "old": "left", "ana": "withdrawn", "ben": "waiting",
    }
    with pytest.raises(NotVisible):
        case.shares.accept(ANA, SESSION, "ana")
    case.shares.accept(BEN, SESSION, "ben")
    assert case.roles(BEN) == {IMAGE: "viewer"}


def test_upgrade_preserves_promotion_after_incidental_removal(beta3_case):
    case = beta3_case("viewer", [(IMAGE, "editor")])
    case.shares.invite(OWNER, SESSION, SECOND, ANA_EMAIL, "viewer", [IMAGE])
    note, = case.shares.my_invitations(ANA)
    case.shares.accept(ANA, SESSION, note.id)
    cursor = case.feed.page(ANA, 0).cursor
    case.shares.remove(OWNER, SESSION, SECOND, ANA)
    assert case.roles(ANA)[IMAGE] == "editor"
    assert all(event.root_id != IMAGE for event in case.feed.page(ANA, cursor).events)
    assert case.rows(
        "SELECT grant_origin, independent_role FROM vault_shares WHERE vault_id = ?", (IMAGE,),
    ) == [("companion", "editor")]
    case.shares.remove(OWNER, SESSION, LEAD, ANA)
    assert IMAGE not in case.roles(ANA)


@pytest.mark.parametrize("role", ["viewer", "editor", "manager"])
def test_upgrade_equal_coverage_ends_with_its_supplier(beta3_case, role):
    case = beta3_case(role)
    assert case.rows(
        "SELECT grant_origin, independent_role FROM vault_shares WHERE vault_id = ?", (IMAGE,),
    ) == [("companion", None)]
    case.shares.remove(OWNER, SESSION, LEAD, ANA)
    assert IMAGE not in case.roles(ANA)
