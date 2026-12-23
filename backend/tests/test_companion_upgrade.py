"""Upgrade the invitation groups produced by 0.7.0-beta.3 on schema 9."""

import pytest

from knowledge_api.audit import AuditLog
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


def _beta3_group(supplier, decisions, pending_for, image_status, accept_second=False):
    # The tagged service stored only each item's last role. Distinct sequences
    # of set_role calls after sending B can leave identical schema 9 rows.
    roles = {LEAD: supplier, IMAGE: "manager" if accept_second else supplier}
    roles.update(decisions)
    rows = [
        ("a", "a", LEAD, ANA, "active", roles[LEAD], ANA_EMAIL),
        ("ai", "a", IMAGE, ANA, image_status, roles[IMAGE], ANA_EMAIL),
    ]
    if accept_second:
        rows.extend([
            ("b", "b", SECOND, ANA, "active", "manager", ANA_EMAIL),
            ("bi", "b", IMAGE, ANA, "removed", "manager", ANA_EMAIL),
        ])
    elif pending_for:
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


def _audit_share(case, share, vault, role, action="accepted", *, old_role=None):
    details = {"vault_id": vault, "role": role}
    if old_role:
        details.update(user_id=ANA, old_role=old_role)
    with case.database.connect() as conn:
        AuditLog(case.database, case.clock).record(
            conn, action=f"share.{action}", actor_user_id=ANA if action in ("accepted", "left") else OWNER,
            device_session_id=SESSION, target_type="share", target_id=share, details=details,
        )


@pytest.fixture
def beta3_case(invitation_group_case):
    case = invitation_group_case
    case.roots.create_root(OWNER, SESSION, root_id=SECOND, name="B.md", kind="file")

    def upgrade(supplier, decisions=(), *, pending_for=None, image_status="active", accept_second=False):
        _insert_shares(case, _beta3_group(supplier, decisions, pending_for, image_status, accept_second))
        # Replay the tagged service's share-targeted events in commit order.
        # All timestamps intentionally tie. No-op set_role had no event on beta.3.
        _audit_share(case, "a", LEAD, supplier)
        _audit_share(case, "ai", IMAGE, supplier)
        roles = {LEAD: supplier, IMAGE: supplier}
        if accept_second:
            _audit_share(case, "b", SECOND, "manager")
            _audit_share(case, "bi", IMAGE, "manager")
            roles[IMAGE] = "manager"
        for vault, role in decisions:
            if roles[vault] != role:
                _audit_share(case, "a" if vault == LEAD else "ai", vault, role,
                             "role_changed", old_role=roles[vault])
                roles[vault] = role
        if image_status != "active":
            _audit_share(case, "ai", IMAGE, roles[IMAGE], image_status)
        with case.database.connect() as conn:
            conn.execute("INSERT INTO companions VALUES (?, ?, ?)", (IMAGE, LEAD, format_utc(case.clock.now())))
        assert case.database.migrate() == 10
        return case

    return upgrade


@pytest.mark.parametrize(("supplier", "decisions", "expected", "saved"), [
    pytest.param("manager", [(LEAD, "viewer")], "manager", None, id="only-note-demoted"),
    pytest.param("viewer", [(LEAD, "editor"), (IMAGE, "editor")], "editor", "editor", id="both-promoted"),
    pytest.param("viewer", [(IMAGE, "manager"), (IMAGE, "editor")], "editor", "editor", id="latest"),
])
def test_upgrade_uses_audited_image_decision(beta3_case, supplier, decisions, expected, saved):
    case = beta3_case(supplier, decisions)
    case.shares.invite(OWNER, SESSION, SECOND, ANA_EMAIL, "viewer", [IMAGE])
    other, = case.shares.my_invitations(ANA)
    case.shares.accept(ANA, SESSION, other.id)
    cursor = case.feed.page(ANA, 0).cursor
    case.shares.remove(OWNER, SESSION, LEAD, ANA)
    assert case.roles(ANA) == {SECOND: "viewer", IMAGE: expected}
    assert case.rows(
        "SELECT grant_origin, independent_role FROM vault_shares WHERE vault_id = ?", (IMAGE,),
    ) == [("companion", saved)]
    changes = [e for e in case.feed.page(ANA, cursor).events if e.root_id == IMAGE]
    if saved:
        assert [(e.kind, e.root.role, e.root.lead_root_id) for e in changes] == [("root.updated", expected, SECOND)]
    else:
        # Neither viewer selection backs the retained manager role.
        assert changes == []
    with pytest.raises(NotVisible):
        case.shares.invite(ANA, SESSION, IMAGE, BEN_EMAIL, "viewer")
    case.shares.remove(OWNER, SESSION, SECOND, ANA)
    assert case.roles(ANA) == {IMAGE: expected}
    assert case.shares.my_invitations(BEN) == [] and IMAGE not in case.roles(BEN)


@pytest.mark.parametrize(("removed", "remaining"), [(LEAD, SECOND), (SECOND, LEAD)])
def test_upgrade_retains_accepted_collision(beta3_case, removed, remaining):
    case = beta3_case("viewer", accept_second=True)
    assert case.rows("SELECT * FROM companion_coverage ORDER BY lead_share_id") == [
        ("a", "ai", "viewer"), ("b", "ai", "manager"),
    ]
    case.shares.remove(OWNER, SESSION, removed, ANA)
    assert case.roles(ANA)[IMAGE] == "manager"
    image = next(r for r in case.roots.list_roots(ANA, 7) if r.id == IMAGE)
    assert image.lead_root_id == (SECOND if remaining == SECOND else None)
    with pytest.raises(NotVisible):
        case.shares.invite(ANA, SESSION, IMAGE, BEN_EMAIL, "viewer")
    case.shares.remove(OWNER, SESSION, remaining, ANA)
    assert case.roles(ANA) == {IMAGE: "manager"}


def test_upgrade_caps_both_accepted_selections_after_demotion(beta3_case):
    case = beta3_case("editor", [(IMAGE, "viewer")], accept_second=True)
    assert case.rows("SELECT role FROM companion_coverage") == [("viewer",), ("viewer",)]
    case.shares.remove(OWNER, SESSION, LEAD, ANA)
    assert case.roles(ANA)[IMAGE] == "viewer"


def test_upgrade_later_collision_still_supplies_its_own_offer(invitation_group_case):
    case = invitation_group_case
    _insert_shares(case, [
        ("a", "a", LEAD, ANA, "active", "editor", ANA_EMAIL),
        ("ai", "a", IMAGE, ANA, "active", "manager", ANA_EMAIL),
        ("b", "b", ATTACHMENT, ANA, "active", "manager", ANA_EMAIL),
        ("bi", "b", IMAGE, ANA, "removed", "manager", ANA_EMAIL),
    ])
    _audit_share(case, "a", LEAD, "viewer")
    _audit_share(case, "ai", IMAGE, "viewer")
    _audit_share(case, "ai", IMAGE, "editor", "raised", old_role="viewer")
    _audit_share(case, "a", LEAD, "editor", "raised", old_role="viewer")
    _audit_share(case, "b", ATTACHMENT, "manager")
    _audit_share(case, "bi", IMAGE, "manager")
    assert case.database.migrate() == 10
    assert case.rows("SELECT * FROM companion_coverage ORDER BY lead_share_id") == [
        ("a", "ai", "viewer"), ("b", "ai", "manager"),
    ]
    assert case.rows("SELECT independent_role FROM vault_shares WHERE id = 'ai'") == [("editor",)]
    case.shares.remove(OWNER, SESSION, ATTACHMENT, ANA)
    assert case.roles(ANA)[IMAGE] == "manager"
    case.shares.remove(OWNER, SESSION, LEAD, ANA)
    assert case.roles(ANA) == {IMAGE: "manager"}


@pytest.mark.parametrize("evidence", ["unclassified", "pre-group", "collision"])
def test_upgrade_standalone_acceptance_on_an_ungrouped_row(invitation_group_case, evidence):
    case = invitation_group_case
    _insert_shares(case, [("i", None, IMAGE, ANA, "active", "manager", ANA_EMAIL)])
    if evidence == "pre-group":
        _audit_share(case, "i", IMAGE, "manager")
    elif evidence == "collision":
        _insert_shares(case, [("d", "d", IMAGE, ANA, "removed", "manager", ANA_EMAIL)])
        _audit_share(case, "d", IMAGE, "manager")
    assert case.database.migrate() == 10
    assert case.roles(ANA)[IMAGE] == "manager"
    if evidence == "unclassified":
        assert case.rows("SELECT grant_origin, independent_role FROM vault_shares") == [(None, None)]
        with pytest.raises(NotVisible):
            case.shares.invite(ANA, SESSION, IMAGE, BEN_EMAIL, "viewer")
    else:
        case.shares.invite(ANA, SESSION, IMAGE, BEN_EMAIL, "viewer")
        offer, = case.shares.my_invitations(BEN)
        assert offer.vault_id == IMAGE


def test_upgrade_does_not_attach_an_ended_share_to_a_regrant(invitation_group_case):
    case = invitation_group_case
    _insert_shares(case, [
        ("a", "a", LEAD, ANA, "active", "manager", ANA_EMAIL),
        ("ai", "a", IMAGE, ANA, "removed", "editor", ANA_EMAIL),
        ("b", "b", ATTACHMENT, ANA, "active", "viewer", ANA_EMAIL),
        ("bi", "b", IMAGE, ANA, "active", "viewer", ANA_EMAIL),
    ])
    _audit_share(case, "a", LEAD, "manager")
    _audit_share(case, "ai", IMAGE, "manager")
    _audit_share(case, "ai", IMAGE, "editor", "role_changed", old_role="manager")
    _audit_share(case, "ai", IMAGE, "editor", "removed")
    _audit_share(case, "b", ATTACHMENT, "viewer")
    _audit_share(case, "bi", IMAGE, "viewer")
    assert case.database.migrate() == 10
    assert case.rows("SELECT * FROM companion_coverage") == [("b", "bi", "viewer")]
    assert case.rows("SELECT independent_role FROM vault_shares WHERE id = 'bi'") == [(None,)]
    case.shares.remove(OWNER, SESSION, ATTACHMENT, ANA)
    assert case.roles(ANA) == {LEAD: "manager", IMAGE: "viewer"}


def test_upgrade_needs_evidence_for_a_role_decision_and_collision(invitation_group_case):
    case = invitation_group_case
    _insert_shares(case, [
        ("a", "a", LEAD, ANA, "active", "viewer", ANA_EMAIL),
        ("ai", "a", IMAGE, ANA, "active", "manager", ANA_EMAIL),
        ("b", "b", ATTACHMENT, ANA, "active", "manager", ANA_EMAIL),
        ("bi", "b", IMAGE, ANA, "removed", "manager", ANA_EMAIL),
    ])
    assert case.database.migrate() == 10
    assert case.rows("SELECT independent_role FROM vault_shares WHERE id = 'ai'") == [(None,)]
    assert case.coverage() == [("a", IMAGE)]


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
    assert case.roles(ANA) == {IMAGE: "viewer"}
    case.shares.leave(ANA, SESSION, IMAGE)
    assert IMAGE not in case.roles(ANA)
    _assert_manager_offer_withdrawn(case)


@pytest.mark.parametrize("decision", ["editor", None])
def test_upgrade_pending_offer_after_supplier_removal(beta3_case, decision):
    decisions = [(IMAGE, decision)] if decision else []
    case = beta3_case("viewer", decisions, pending_for=ANA_EMAIL)
    case.shares.remove(OWNER, SESSION, LEAD, ANA)
    assert case.roles(ANA) == {IMAGE: decision or "viewer"}
    assert case.rows(
        "SELECT independent_role FROM vault_shares WHERE vault_id = ? AND status = 'withdrawn'", (IMAGE,),
    ) == [(decision,)]
    _assert_manager_offer_withdrawn(case, image_role=decision or "viewer")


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
        assert case.roles(ANA) == {IMAGE: "viewer"}
        case.shares.remove(OWNER, SESSION, IMAGE, ANA)
    assert IMAGE not in case.roles(ANA)
    _assert_manager_offer_withdrawn(case)


def test_upgrade_keeps_group_for_fresh_grantee(beta3_case):
    case = beta3_case("editor", pending_for=BEN_EMAIL)
    offer, = case.shares.my_invitations(BEN)
    assert offer.vault_id == SECOND
    assert [item.root_id for item in offer.companions] == [IMAGE]
    case.shares.accept(BEN, SESSION, offer.id)
    assert case.roles(BEN) == {SECOND: "manager", IMAGE: "manager"}
    # An unanswered invitation first grants access after the upgrade.
    case.shares.leave(BEN, SESSION, SECOND)
    assert case.roles(BEN) == {}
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
    assert case.roles(ANA) == {IMAGE: "editor"}


@pytest.mark.parametrize("role", ["viewer", "editor", "manager"])
@pytest.mark.parametrize("end", ["remove", "leave"])
def test_upgrade_preserves_image_until_explicit_end(beta3_case, role, end):
    case = beta3_case(role)
    assert case.rows(
        "SELECT grant_origin, independent_role FROM vault_shares WHERE vault_id = ?", (IMAGE,),
    ) == [("companion", None)]
    cursor = case.feed.page(ANA, 0).cursor
    if end == "remove":
        case.shares.remove(OWNER, SESSION, LEAD, ANA)
    else:
        case.shares.leave(ANA, SESSION, LEAD)
    assert case.roles(ANA) == {IMAGE: role}
    image, = case.roots.list_roots(ANA, 7)
    assert image.lead_root_id is None
    assert [(e.root_id, e.kind) for e in case.feed.page(ANA, cursor).events if e.root_id == IMAGE] == [
        (IMAGE, "root.updated"),
    ]
    assert case.rows("SELECT kind FROM kick_outbox WHERE target_id = ?", (f"{ANA}:{IMAGE}",)) == []
    assert case.rows("SELECT action FROM audit_events WHERE target_id = 'ai'") == [("share.accepted",)]
    if end == "remove":
        case.shares.remove(OWNER, SESSION, IMAGE, ANA)
    else:
        case.shares.leave(ANA, SESSION, IMAGE)
    assert case.roles(ANA) == {}


@pytest.mark.parametrize("source", ["immediate", "skipped-selection"])
def test_upgrade_preserves_beta3_grants_with_missing_supplier_evidence(invitation_group_case, source):
    case = invitation_group_case
    # Both grant_companions and re-inviting an active grantee wrote an
    # ungrouped image without an acceptance. A skipped selection wrote no row.
    immediate = source == "immediate"
    _insert_shares(case, [
        ("a", "a", LEAD, ANA, "active", "manager", ANA_EMAIL),
        ("ai", None if immediate else "a", IMAGE, ANA, "active", "manager", ANA_EMAIL),
    ])
    _audit_share(case, "a", LEAD, "manager")
    if not immediate:
        _audit_share(case, "ai", IMAGE, "manager")
        _insert_shares(case, [("b", "b", ATTACHMENT, ANA, "active", "editor", ANA_EMAIL)])
        _audit_share(case, "b", ATTACHMENT, "editor")
    with case.database.connect() as conn:
        conn.execute("INSERT INTO companions VALUES (?, ?, ?)", (IMAGE, LEAD, format_utc(case.clock.now())))
    assert case.database.migrate() == 10
    assert case.coverage() == ([] if immediate else [("a", IMAGE)])
    assert case.rows("SELECT legacy_role, direct_role FROM vault_shares WHERE id = 'ai'") == [("manager", None)]
    case.shares.remove(OWNER, SESSION, LEAD, ANA)
    if not immediate:
        assert case.roles(ANA) == {ATTACHMENT: "editor", IMAGE: "manager"}
        case.shares.leave(ANA, SESSION, ATTACHMENT)
    assert case.roles(ANA) == {IMAGE: "manager"}
    with pytest.raises(NotVisible):
        case.shares.invite(ANA, SESSION, IMAGE, BEN_EMAIL, "viewer")


@pytest.mark.parametrize("regrant", [False, True])
def test_upgrade_new_companion_on_old_lead_cascades(beta3_case, regrant):
    case = beta3_case("editor")
    if regrant:
        case.shares.remove(OWNER, SESSION, IMAGE, ANA)
    case.shares.grant_companions(OWNER, SESSION, LEAD, [IMAGE, ATTACHMENT])
    assert case.roles(ANA) == {LEAD: "editor", IMAGE: "editor", ATTACHMENT: "editor"}
    case.shares.remove(OWNER, SESSION, LEAD, ANA)
    assert case.roles(ANA) == ({} if regrant else {IMAGE: "editor"})


def test_direct_viewer_cannot_invite_through_new_manager_coverage(invitation_group_case):
    case = invitation_group_case
    assert case.database.migrate() == 10
    case.shares.invite(OWNER, SESSION, IMAGE, ANA_EMAIL, "viewer")
    direct, = case.shares.my_invitations(ANA)
    case.shares.accept(ANA, SESSION, direct.id)
    case.shares.invite(OWNER, SESSION, LEAD, ANA_EMAIL, "manager", [IMAGE])
    note, = case.shares.my_invitations(ANA)
    case.shares.accept(ANA, SESSION, note.id)
    assert case.roles(ANA) == {LEAD: "manager", IMAGE: "manager"}
    with pytest.raises(NotVisible):
        case.shares.invite(ANA, SESSION, IMAGE, BEN_EMAIL, "viewer")
    assert case.shares.my_invitations(BEN) == []
    case.shares.remove(OWNER, SESSION, LEAD, ANA)
    assert case.roles(ANA) == {IMAGE: "viewer"}
    case.shares.set_role(OWNER, SESSION, IMAGE, ANA, "manager")
    case.shares.invite(ANA, SESSION, IMAGE, BEN_EMAIL, "viewer")
    offer, = case.shares.my_invitations(BEN)
    assert offer.vault_id == IMAGE


@pytest.mark.parametrize("source", ["group", "immediate", "promoted-before-acceptance"])
def test_upgrade_keeps_manager_access_separate_from_direct_viewer(invitation_group_case, source):
    case = invitation_group_case
    collision = source == "promoted-before-acceptance"
    _insert_shares(case, [
        ("i", "i", IMAGE, ANA, "removed" if collision else "active", "viewer" if collision else "manager", ANA_EMAIL),
        ("a", "a", LEAD, ANA, "active", "viewer" if collision else "manager", ANA_EMAIL),
    ])
    if collision:
        _insert_shares(case, [("ai", None, IMAGE, ANA, "active", "manager", ANA_EMAIL)])
        _audit_share(case, "a", LEAD, "viewer")
        _audit_share(case, "ai", IMAGE, "manager", "role_changed", old_role="viewer")
        _audit_share(case, "i", IMAGE, "viewer")
    else:
        _audit_share(case, "i", IMAGE, "viewer")
        _audit_share(case, "a", LEAD, "manager")
        if source == "group":
            _insert_shares(case, [("ai", "a", IMAGE, ANA, "removed", "manager", ANA_EMAIL)])
            _audit_share(case, "ai", IMAGE, "manager")
    assert case.database.migrate() == 10
    assert case.rows(
        "SELECT role, direct_role, legacy_role FROM vault_shares WHERE vault_id = ? AND status = 'active'", (IMAGE,),
    ) == [("manager", "viewer", "manager")]
    with pytest.raises(NotVisible):
        case.shares.invite(ANA, SESSION, IMAGE, BEN_EMAIL, "viewer")
    case.shares.remove(OWNER, SESSION, LEAD, ANA)
    assert case.roles(ANA) == {IMAGE: "manager"}
    with pytest.raises(NotVisible):
        case.shares.invite(ANA, SESSION, IMAGE, BEN_EMAIL, "viewer")
    assert case.shares.my_invitations(BEN) == []
    case.shares.set_role(OWNER, SESSION, IMAGE, ANA, "manager")
    case.shares.invite(ANA, SESSION, IMAGE, BEN_EMAIL, "viewer")
    offer, = case.shares.my_invitations(BEN)
    assert offer.vault_id == IMAGE


@pytest.mark.parametrize("decision", [None, "viewer", "manager"])
def test_upgrade_temporary_raise_falls_back_to_retained_grant(beta3_case, decision):
    case = beta3_case("editor")
    case.shares.invite(OWNER, SESSION, SECOND, ANA_EMAIL, "manager", [IMAGE])
    offer, = case.shares.my_invitations(ANA)
    case.shares.accept(ANA, SESSION, offer.id)
    assert case.roles(ANA)[IMAGE] == "manager"
    if decision:
        case.shares.set_role(OWNER, SESSION, IMAGE, ANA, decision)
    case.shares.remove(OWNER, SESSION, LEAD, ANA)
    assert case.roles(ANA) == {SECOND: "manager", IMAGE: decision or "manager"}
    case.shares.leave(ANA, SESSION, SECOND)
    assert case.roles(ANA) == {IMAGE: decision or "editor"}
