"""Upgrade the invitation groups produced by 0.7.0-beta.3 on schema 9."""

import pytest

from knowledge_api.clock import format_utc
from knowledge_api.db import Database
from knowledge_api.sync.policy import NotVisible
from tests.test_sync_invitation_groups import (
    ANA, BEN, IMAGE, LEAD, OWNER, SESSION, invitation_group_case,
)

SECOND = "15" * 16


@pytest.fixture
def database(tmp_path, monkeypatch):
    db = Database(tmp_path / "schema9.db")
    with monkeypatch.context() as patch:
        patch.setattr(db, "_migrations", lambda: [(n, path) for n, path in Database._migrations() if n <= 9])
        assert db.migrate() == 9
    return db


def _beta3_group(supplier, decision, pending_manager):
    # Schema 9 kept only the final role on a member, including a set_role
    # after sending B. Replay the tagged service's rows with stable share ids.
    rows = [
        ("a", "a", LEAD, ANA, "active", supplier),
        ("ai", "a", IMAGE, ANA, "active", decision or supplier),
    ]
    if pending_manager:
        rows.extend([
            ("b", "b", SECOND, None, "waiting", "manager"),
            ("bi", "b", IMAGE, None, "waiting", "manager"),
        ])
    return rows


@pytest.fixture
def beta3_case(invitation_group_case):
    case = invitation_group_case
    case.roots.create_root(OWNER, SESSION, root_id=SECOND, name="B.md", kind="file")

    def upgrade(supplier, decision=None, *, pending_manager=False):
        now = format_utc(case.clock.now())
        rows = _beta3_group(supplier, decision, pending_manager)
        with case.database.connect() as conn:
            conn.executemany(
                """INSERT INTO vault_shares
                   (id, group_id, vault_id, user_id, status, role, email, invited_by,
                    created_at, updated_at, expires_at)
                   VALUES (?, ?, ?, ?, ?, ?, 'ana@example.com', ?, ?, ?,
                           strftime('%Y-%m-%dT%H:%M:%SZ', ?, '+30 days'))""",
                [(*row, OWNER, now, now, now) for row in rows],
            )
            conn.execute("INSERT INTO companions VALUES (?, ?, ?)", (IMAGE, LEAD, now))
        assert case.database.migrate() == 10
        return case

    return upgrade


def test_upgrade_preserves_demotion_against_pending_manager(beta3_case):
    case = beta3_case("editor", "viewer", pending_manager=True)
    assert case.rows(
        "SELECT role, independent_role FROM vault_shares WHERE vault_id = ? AND status = 'waiting'", (IMAGE,),
    ) == [("manager", "viewer")]
    older, = case.shares.my_invitations(ANA)
    assert older.vault_id == SECOND
    case.shares.accept(ANA, SESSION, older.id)
    with pytest.raises(NotVisible):
        case.shares.invite(ANA, SESSION, IMAGE, "ben@example.com", "viewer")
    assert case.roles(ANA)[IMAGE] == "viewer"
    case.shares.remove(OWNER, SESSION, SECOND, ANA)
    assert case.roles(ANA)[IMAGE] == "viewer"
    assert case.shares.my_invitations(BEN) == []
    assert IMAGE not in case.roles(BEN)
    assert case.feed.page(BEN, 0).events == []
    assert case.rows(
        "SELECT independent_role FROM vault_shares WHERE vault_id = ? AND status = 'active'", (IMAGE,),
    ) == [("viewer",)]


def test_upgrade_survivor_ends_before_answer(beta3_case):
    case = beta3_case("editor", "viewer", pending_manager=True)
    assert case.roles(ANA)[IMAGE] == "viewer"
    pending, = case.shares.my_invitations(ANA)
    assert pending.vault_id == SECOND
    case.shares.leave(ANA, SESSION, LEAD)
    assert IMAGE not in case.roles(ANA)

    case.shares.accept(ANA, SESSION, pending.id)
    assert case.roles(ANA)[SECOND] == "manager"
    assert case.roles(ANA)[IMAGE] == "viewer"
    with pytest.raises(NotVisible):
        case.shares.invite(ANA, SESSION, IMAGE, "ben@example.com", "viewer")
    assert case.shares.my_invitations(BEN) == []
    assert IMAGE not in case.roles(BEN)

    case.shares.remove(OWNER, SESSION, SECOND, ANA)
    assert IMAGE not in case.roles(ANA)
    assert IMAGE not in case.roles(BEN)
    assert case.feed.page(BEN, 0).events == []


@pytest.mark.parametrize("decision", ["editor", None])
def test_upgrade_pending_offer_after_supplier_removal(beta3_case, decision):
    case = beta3_case("viewer", decision, pending_manager=True)
    pending, = case.shares.my_invitations(ANA)
    case.shares.remove(OWNER, SESSION, LEAD, ANA)
    assert IMAGE not in case.roles(ANA)
    case.shares.accept(ANA, SESSION, pending.id)
    assert case.roles(ANA)[IMAGE] == (decision or "manager")


def test_upgrade_preserves_promotion_after_incidental_removal(beta3_case):
    case = beta3_case("viewer", "editor")
    case.shares.invite(OWNER, SESSION, SECOND, "ana@example.com", "viewer", [IMAGE])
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
