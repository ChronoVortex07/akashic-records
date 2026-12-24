from __future__ import annotations

from dataclasses import dataclass
from types import SimpleNamespace

import pytest

from knowledge_api.audit import AuditLog
from knowledge_api.db import Database
from knowledge_api.sync.account_feed import AccountFeed, AccountFeedCoordinator
from knowledge_api.sync.models import TreeOp
from knowledge_api.sync.policy import NotVisible, VaultRole, vault_role
from knowledge_api.sync.roots import RootService
from knowledge_api.sync.shares import ShareService
from knowledge_api.sync.tree import TreeService
from tests.conftest import FakeClock, make_share
from tests.test_account_feed import CommitCheckingNotifier
from tests.test_accounts import insert_user
from tests.test_api_shares import share_api
from tests.test_api_sync import FakeSyncClient
from tests.test_api_v2 import _auth, _error, _exchange
from tests.test_sync_nesting import nest, _stable_error


OWNER, MEMBER, DIRECT = (value * 16 for value in ("01", "02", "03"))
ROOT, NESTED, DEEP = (value * 16 for value in ("10", "11", "12"))
SESSION = "30" * 16


@dataclass
class AccessCase:
    db: Database
    clock: FakeClock
    roots: RootService
    shares: ShareService
    feed: AccountFeed
    notifier: CommitCheckingNotifier

    def events(self, user=MEMBER):
        return [(e.kind, e.root_id) for e in self.feed.page(user, 0).events]

    def kicks(self):
        with self.db.connect() as conn:
            return [tuple(r) for r in conn.execute(
                "SELECT kind, target_id FROM kick_outbox ORDER BY id"
            )]


@pytest.fixture
def access_case(database, clock):
    for user_id, name in ((OWNER, "Owner"), (MEMBER, "Member"), (DIRECT, "Direct")):
        insert_user(database, clock, user_id, email=f"{name.lower()}@example.com", display_name=name)
    notifier = CommitCheckingNotifier(database)
    feed = AccountFeed(database, clock)
    coordinator = AccountFeedCoordinator(feed, notifier)
    roots = RootService(database, clock, coordinator)
    shares = ShareService(database, AuditLog(database, clock), clock, coordinator, sync_client=FakeSyncClient())
    tree = TreeService(database, AuditLog(database, clock), clock, notifier)
    for root, name in ((ROOT, "Private parent"), (NESTED, "Nested"), (DEEP, "Deep")):
        roots.create_root(OWNER, SESSION, root_id=root, name=name, kind="folder")
    for parent, child, mount in ((ROOT, NESTED, "20" * 16), (NESTED, DEEP, "21" * 16)):
        tree.apply_ops(OWNER, SESSION, parent, [TreeOp(mount, "create", mount, name="Mount", kind="folder")])
        with database.connect() as conn:
            nest(conn, parent, child, mount)
    with database.connect() as conn:
        conn.execute("DELETE FROM account_feed_events")
        conn.execute("DELETE FROM account_feed_state")
    notifier.account.clear()
    return AccessCase(database, clock, roots, shares, feed, notifier)


@pytest.fixture
def nesting_case(share_api):
    app, client, _, pairs = share_api
    session = pairs[OWNER].device_session_id
    app.root_service.rename_root(OWNER, ROOT, "Projects")
    for root, name in ((NESTED, "Nested"), (DEEP, "Deep")):
        app.root_service.create_root(OWNER, session, root_id=root, name=name, kind="folder")
    for parent, child, mount in ((ROOT, NESTED, "20" * 16), (NESTED, DEEP, "21" * 16)):
        app.tree_service.apply_ops(OWNER, session, parent, [TreeOp(mount, "create", mount, name="Mount", kind="folder")])
        with app.database.connect() as conn:
            nest(conn, parent, child, mount)
    return SimpleNamespace(
        app=app, client=client, owner_id=OWNER, member_id=MEMBER,
        owner_session_id=session,
        owner_headers={**_auth(pairs[OWNER].access_token), "X-Akashic-Client-Revision": "7"},
        member_headers={**_auth(pairs[MEMBER].access_token), "X-Akashic-Client-Revision": "7"},
    )


@pytest.mark.parametrize("direct_editor", [False, True])
def test_role_change_on_the_parent_kicks_nested_roots(access_case, direct_editor):
    case = access_case
    make_share(case.db, ROOT, MEMBER, "editor")
    if direct_editor:
        make_share(case.db, NESTED, MEMBER, "editor")
    case.shares.set_role(OWNER, SESSION, ROOT, MEMBER, "viewer")
    changed = [ROOT] if direct_editor else [ROOT, NESTED, DEEP]
    assert case.kicks() == [("user_root", f"{MEMBER}:{root}") for root in changed]
    assert case.events() == [("root.updated", root) for root in changed]
    # Another person's change refreshes the owner's people view of each changed root.
    assert case.events(OWNER) == [("root.updated", root) for root in changed]
    assert [user for user, _ in case.notifier.account] == [MEMBER] * len(changed) + [OWNER] * len(changed)
    with case.db.connect() as conn:
        assert [tuple(r) for r in conn.execute(
            "SELECT root_id, nested FROM account_feed_events WHERE user_id = ? ORDER BY seq", (MEMBER,),
        )] == [(root, int(root != ROOT)) for root in changed]


@pytest.mark.parametrize("operation", ["remove", "leave"])
def test_removal_from_the_parent_keeps_a_direct_nested_grant(access_case, operation):
    case = access_case
    make_share(case.db, ROOT, MEMBER, "editor")
    make_share(case.db, NESTED, MEMBER, "viewer")
    if operation == "remove":
        case.shares.remove(OWNER, SESSION, ROOT, MEMBER)
    else:
        case.shares.leave(MEMBER, SESSION, ROOT)
    assert case.events() == [
        ("root.removed", ROOT), ("root.updated", NESTED), ("root.updated", DEEP),
    ]
    assert case.kicks() == [("user_root", f"{MEMBER}:{root}") for root in (ROOT, NESTED, DEEP)]
    nested = case.feed.page(MEMBER, 0).events[1].root
    assert (nested.role, nested.parent) == (VaultRole.VIEWER, None)
    assert case.events(OWNER) == [("root.updated", root) for root in (ROOT, NESTED, DEEP)]


def test_accept_notifies_the_owner_for_the_root_and_its_nested_roots(access_case):
    case = access_case
    case.shares.invite(OWNER, SESSION, ROOT, "member@example.com", "editor")
    invitation, = case.shares.my_invitations(MEMBER)
    case.shares.accept(MEMBER, SESSION, invitation.id)
    assert case.events(OWNER) == [("root.updated", root) for root in (ROOT, NESTED, DEEP)]
    # The accepter's own events are unchanged: no extra roster event on top.
    assert case.events() == [("root.added", root) for root in (ROOT, NESTED, DEEP)]


@pytest.mark.parametrize("operation", ["remove", "leave", "set_role"])
def test_roster_change_notifies_every_other_member_once(access_case, operation):
    case = access_case
    make_share(case.db, ROOT, MEMBER, "editor")
    make_share(case.db, ROOT, DIRECT, "viewer")
    if operation == "remove":
        case.shares.remove(OWNER, SESSION, ROOT, MEMBER)
    elif operation == "leave":
        case.shares.leave(MEMBER, SESSION, ROOT)
    else:
        case.shares.set_role(OWNER, SESSION, ROOT, MEMBER, "viewer")
    roster = [("root.updated", root) for root in (ROOT, NESTED, DEEP)]
    assert case.events(DIRECT) == roster
    assert case.events(OWNER) == roster
    own = "root.updated" if operation == "set_role" else "root.removed"
    assert case.events() == [(own, root) for root in (ROOT, NESTED, DEEP)]


def test_ending_a_raise_under_a_folder_moves_its_files_onto_the_folder_share(access_case):
    case = access_case
    image = "13" * 16
    case.roots.create_root(OWNER, SESSION, root_id=image, name="Image.png", kind="file")
    make_share(case.db, ROOT, MEMBER, "viewer")
    case.shares.set_role(OWNER, SESSION, NESTED, MEMBER, "editor")
    case.shares.grant_companions(OWNER, SESSION, NESTED, [image])
    with case.db.connect() as conn:
        assert vault_role(conn, MEMBER, image) is VaultRole.EDITOR

    # Back to the folder's role: the image the raise shared stays, at most at the folder's role.
    case.shares.remove(OWNER, SESSION, NESTED, MEMBER)
    with case.db.connect() as conn:
        assert vault_role(conn, MEMBER, NESTED) is VaultRole.VIEWER
        assert vault_role(conn, MEMBER, image) is VaultRole.VIEWER

    # It now follows the folder's share: removing the person from the folder ends it too.
    case.shares.remove(OWNER, SESSION, ROOT, MEMBER)
    with case.db.connect() as conn:
        assert vault_role(conn, MEMBER, NESTED) is None
        assert vault_role(conn, MEMBER, image) is None


def test_waiting_invitation_emits_nothing(access_case):
    case = access_case
    make_share(case.db, ROOT, DIRECT, "viewer")
    case.shares.invite(OWNER, SESSION, ROOT, "member@example.com", "editor")
    assert case.events(OWNER) == []
    assert case.events(DIRECT) == []


def test_a_nested_only_member_hears_a_parent_roster_change(access_case):
    case = access_case
    make_share(case.db, NESTED, DIRECT, "viewer")
    case.shares.invite(OWNER, SESSION, ROOT, "member@example.com", "editor")
    invitation, = case.shares.my_invitations(MEMBER)
    case.shares.accept(MEMBER, SESSION, invitation.id)
    assert case.events(DIRECT) == [("root.updated", NESTED), ("root.updated", DEEP)]
    assert case.events(OWNER) == [("root.updated", root) for root in (ROOT, NESTED, DEEP)]


@pytest.mark.parametrize("other_grant", [None, ROOT, DEEP], ids=["none", "above", "below"])
def test_companion_inheritance_ends_with_the_last_folder_grant(access_case, monkeypatch, other_grant):
    import knowledge_api.sync.shares as shares_module
    from knowledge_api.sync.access_change import apply_access_change, capture_access

    case = access_case
    image = "13" * 16
    case.roots.create_root(OWNER, SESSION, root_id=image, name="Image.png", kind="file")
    with case.db.connect() as conn:
        conn.execute("UPDATE vaults SET parent_root_id = ? WHERE id = ?", (DEEP, image))
    if other_grant:
        make_share(case.db, other_grant, MEMBER, "viewer")
    case.shares.invite(OWNER, SESSION, NESTED, "member@example.com", "editor", [image])
    invitation, = case.shares.my_invitations(MEMBER)
    case.shares.accept(MEMBER, SESSION, invitation.id)
    with case.db.connect() as conn:
        share_ids = dict(conn.execute("SELECT vault_id, id FROM vault_shares WHERE user_id = ?", (MEMBER,)))

    def removed_shares():
        with case.db.connect() as conn:
            return [row[0] for row in conn.execute(
                "SELECT target_id FROM audit_events WHERE action = 'share.removed' ORDER BY seq"
            )]

    cursor = case.feed.page(MEMBER, 0).cursor
    kick_count = len(case.kicks())
    captures = []
    changes = []

    def capture(conn, root_ids):
        captures.append(tuple(root_ids))
        return capture_access(conn, captures[-1])

    def apply(conn, before, after, now, account_events):
        changes.append((before, after))
        return apply_access_change(conn, before, after, now, account_events)

    monkeypatch.setattr(shares_module, "capture_access", capture)
    monkeypatch.setattr(shares_module, "apply_access_change", apply)
    case.shares.remove(OWNER, SESSION, NESTED, MEMBER)

    # The nested image also appears through descendant expansion. Diff its final role only once.
    with case.db.connect() as conn:
        assert conn.execute(
            "SELECT status FROM vault_shares WHERE id = ?", (share_ids[image],),
        ).fetchone()[0] == "removed"
    assert captures == [(NESTED, image), (NESTED, image)]
    assert len(changes) == 1
    assert removed_shares() == [invitation.id, share_ids[image]]
    expected = [
        ("root.updated" if other_grant == ROOT else "root.removed", NESTED),
        ("root.updated" if other_grant else "root.removed", DEEP),
        ("root.updated" if other_grant else "root.removed", image),
    ]
    page = case.feed.page(MEMBER, cursor)
    assert [(e.kind, e.root_id) for e in page.events] == expected
    assert case.kicks()[kick_count:] == [("user_root", f"{MEMBER}:{root}") for _, root in expected]

    if other_grant:
        assert page.events[-1].root.role == VaultRole.VIEWER
        kick_count = len(case.kicks())
        case.shares.remove(OWNER, SESSION, other_grant, MEMBER)

        lost = [ROOT, NESTED, DEEP, image] if other_grant == ROOT else [DEEP, image]
        assert removed_shares() == [invitation.id, share_ids[image], share_ids[other_grant]]
        assert case.kicks()[kick_count:] == [("user_root", f"{MEMBER}:{root}") for root in lost]
        assert [(e.kind, e.root_id) for e in case.feed.page(MEMBER, page.cursor).events] == [
            ("root.removed", root) for root in lost
        ]
    assert case.roots.list_roots(MEMBER, 7) == []


def test_trash_of_parent_removes_nested_for_everyone_and_restore_readds_them(access_case):
    case = access_case
    make_share(case.db, ROOT, MEMBER, "editor")
    make_share(case.db, NESTED, DIRECT, "manager")
    expected = {(user, root) for user in (OWNER, MEMBER) for root in (ROOT, NESTED, DEEP)}
    expected |= {(DIRECT, NESTED), (DIRECT, DEEP)}
    case.roots.trash_root(OWNER, SESSION, ROOT)
    assert set(case.kicks()) == {("user_root", f"{user}:{root}") for user, root in expected}
    assert len(case.kicks()) == len(expected)
    for user in (OWNER, MEMBER, DIRECT):
        assert set(case.events(user)) == {("root.removed", root) for u, root in expected if u == user}
    kicks = case.kicks()
    case.roots.restore_root(OWNER, SESSION, ROOT)
    assert case.kicks() == kicks  # None -> role has no old connection to revoke.
    for user in (OWNER, MEMBER, DIRECT):
        roots = sorted(root for u, root in expected if u == user)
        assert case.events(user) == [(kind, root) for kind in ("root.removed", "root.added") for root in roots]
    assert len(case.notifier.account) == 2 * len(expected)


def test_accept_on_parent_adds_every_newly_visible_nested_root(access_case):
    case = access_case
    case.shares.invite(OWNER, SESSION, ROOT, "member@example.com", "editor")
    invitation, = case.shares.my_invitations(MEMBER)
    case.shares.accept(MEMBER, SESSION, invitation.id)
    assert case.events() == [("root.added", root) for root in (ROOT, NESTED, DEEP)]
    assert case.kicks() == []
    assert [user for user, _ in case.notifier.account] == [MEMBER] * 3 + [OWNER] * 3


def test_capture_access_includes_ancestors_and_deduplicates_overlapping_roots(access_case):
    from knowledge_api.sync.access_change import capture_access

    case = access_case
    make_share(case.db, ROOT, MEMBER, "editor")
    make_share(case.db, NESTED, DIRECT, "viewer")
    with case.db.connect() as conn:
        snapshot = capture_access(conn, iter((NESTED, DEEP, NESTED)))
    assert snapshot == {
        (user, root): role for root in (NESTED, DEEP)
        for user, role in ((OWNER, VaultRole.OWNER), (MEMBER, VaultRole.EDITOR), (DIRECT, VaultRole.VIEWER))
    }


@pytest.mark.parametrize("operation", ["set_role", "raise", "remove", "leave", "accept", "trash", "restore"])
def test_access_events_share_the_mutations_transaction(access_case, monkeypatch, operation):
    import knowledge_api.sync.roots as roots_module
    import knowledge_api.sync.shares as shares_module
    from knowledge_api.sync.access_change import apply_access_change

    case = access_case
    make_share(case.db, ROOT, MEMBER, "editor")
    if operation == "accept":
        case.shares.invite(OWNER, SESSION, ROOT, "direct@example.com", "viewer")
        invitation, = case.shares.my_invitations(DIRECT)
    if operation == "restore":
        case.roots.trash_root(OWNER, SESSION, ROOT)

    def state():
        with case.db.connect() as conn:
            return [list(map(tuple, conn.execute(f"SELECT * FROM {table}"))) for table in (
                "vaults", "vault_shares", "audit_events", "kick_outbox", "account_feed_events", "account_feed_state",
            )]

    before, published = state(), list(case.notifier.account)

    def fail_after_apply(*args, **kwargs):
        result = apply_access_change(*args, **kwargs)
        assert result
        raise RuntimeError("injected after access change")

    monkeypatch.setattr(roots_module if operation in {"trash", "restore"} else shares_module,
                        "apply_access_change", fail_after_apply)
    with pytest.raises(RuntimeError, match="injected after access change"):
        if operation in {"trash", "restore"}:
            getattr(case.roots, f"{operation}_root")(OWNER, SESSION, ROOT)
        elif operation == "accept":
            case.shares.accept(DIRECT, SESSION, invitation.id)
        elif operation == "leave":
            case.shares.leave(MEMBER, SESSION, ROOT)
        elif operation == "raise":
            case.shares.set_role(OWNER, SESSION, NESTED, MEMBER, "manager")
        else:
            getattr(case.shares, operation)(OWNER, SESSION, ROOT, MEMBER, *(["viewer"] if operation == "set_role" else []))
    assert state() == before
    assert case.notifier.account == published


def test_capture_access_omits_hidden_roots_and_inactive_people(access_case):
    from knowledge_api.sync.access_change import capture_access

    case = access_case
    make_share(case.db, ROOT, MEMBER, "editor")
    make_share(case.db, NESTED, DIRECT, "viewer", "waiting")
    tree = TreeService(case.db, AuditLog(case.db, case.clock), case.clock, case.notifier)
    result, = tree.apply_ops(OWNER, SESSION, ROOT, [TreeOp("ee" * 16, "delete", "20" * 16)])
    assert result.status == "ok"
    with case.db.connect() as conn:
        assert capture_access(conn, [ROOT]) == {(OWNER, ROOT): VaultRole.OWNER, (MEMBER, ROOT): VaultRole.EDITOR}
        conn.execute("UPDATE users SET status = 'suspended' WHERE id = ?", (MEMBER,))
        assert capture_access(conn, [ROOT]) == {(OWNER, ROOT): VaultRole.OWNER}
        conn.execute("UPDATE users SET status = 'suspended' WHERE id = ?", (OWNER,))
        assert capture_access(conn, [ROOT]) == {}


def test_nested_grantee_learns_nothing_of_the_parent(nesting_case):
    case = nesting_case
    app, client = case.app, case.client
    inherited_user = insert_user(app.database, app.clock, "04" * 16, email="inherited@example.com", display_name="Inherited")
    make_share(app.database, ROOT, inherited_user.id, "editor")
    make_share(app.database, NESTED, case.member_id, "manager")
    response = client.get(f"/v2/vaults/{NESTED}/people", headers=case.member_headers)
    assert response.status_code == 200
    people = response.json()["people"]
    inherited, = [p for p in people if p["user_id"] == inherited_user.id]
    assert inherited["role"] == "editor" and inherited["inherited"] is True
    assert all(set(p) == {"user_id", "display_name", "role", "email", "inherited", "inherited_role"} for p in people)
    assert ROOT not in response.text and "Projects" not in response.text
    for endpoint in ("people", "tree", "feed"):
        denied = client.get(f"/v2/vaults/{ROOT}/{endpoint}", headers=case.member_headers)
        missing = client.get(f"/v2/vaults/{'ff' * 16}/{endpoint}", headers=case.member_headers)
        assert denied.status_code == missing.status_code == 404
        assert _stable_error(denied) == _stable_error(missing)
    app.share_service.set_role(case.owner_id, case.owner_session_id, NESTED, case.member_id, "editor")
    events = app.account_feed.page(case.member_id, 0).events
    assert {e.root_id for e in events} == {NESTED, DEEP}
    assert all(e.root.parent is None for e in events if e.root_id == NESTED)
    assert ROOT not in str(events) and "Projects" not in str(events)


def test_people_reports_the_inherited_floor_of_a_raised_member(nesting_case):
    case = nesting_case
    app, client = case.app, case.client
    make_share(app.database, ROOT, case.member_id, "viewer")
    make_share(app.database, NESTED, case.member_id, "editor")
    by_id = lambda response: {p["user_id"]: p for p in response.json()["people"]}
    nested = by_id(client.get(f"/v2/vaults/{NESTED}/people", headers=case.owner_headers))
    member = nested[case.member_id]
    assert (member["role"], member["inherited"], member["inherited_role"]) == ("editor", False, "viewer")
    assert nested[case.owner_id]["inherited_role"] is None
    top = by_id(client.get(f"/v2/vaults/{ROOT}/people", headers=case.owner_headers))
    assert top[case.member_id]["inherited_role"] is None
    # Like email, the floor is only for people who can change roles.
    reader = insert_user(app.database, app.clock, "04" * 16, email="reader@example.com", display_name="Reader")
    make_share(app.database, NESTED, reader.id, "viewer")
    headers = {**_auth(_exchange(client, app, reader).access_token), "X-Akashic-Client-Revision": "7"}
    seen = by_id(client.get(f"/v2/vaults/{NESTED}/people", headers=headers))
    assert seen[case.member_id]["role"] == "editor"
    assert all(p["inherited_role"] is None for p in seen.values())


@pytest.mark.parametrize("action", ["viewer", "editor", "remove", "leave"])
def test_inherited_role_cannot_be_lowered_or_removed(nesting_case, action):
    case = nesting_case
    make_share(case.app.database, ROOT, case.member_id, "editor")
    path = f"/v2/vaults/{NESTED}/people/{case.member_id}"
    if action == "remove":
        response = case.client.delete(path, headers=case.owner_headers)
    elif action == "leave":
        response = case.client.post(f"/v2/vaults/{NESTED}/leave", headers=case.member_headers)
    else:
        response = case.client.put(path, headers=case.owner_headers, json={"role": action})
    _error(response, 409, "role_inherited")
    with case.app.database.connect() as conn:
        assert conn.execute("SELECT count(*) FROM vault_shares WHERE vault_id = ?", (NESTED,)).fetchone()[0] == 0
        assert conn.execute("SELECT count(*) FROM kick_outbox").fetchone()[0] == 0


@pytest.mark.parametrize("existing_direct", [False, True])
def test_raising_inherited_role_creates_active_grant_without_invitation(nesting_case, existing_direct):
    case = nesting_case
    make_share(case.app.database, ROOT, case.member_id, "editor")
    if existing_direct:
        make_share(case.app.database, NESTED, case.member_id, "viewer")
    response = case.client.put(f"/v2/vaults/{NESTED}/people/{case.member_id}",
                               headers=case.owner_headers, json={"role": "manager"})
    assert response.status_code == 200
    assert response.json()["role"] == "manager" and response.json()["inherited"] is False
    with case.app.database.connect() as conn:
        row, = conn.execute("SELECT role, status FROM vault_shares WHERE vault_id = ?", (NESTED,)).fetchall()
        assert tuple(row) == ("manager", "active")
        assert conn.execute("SELECT count(*) FROM audit_events WHERE action = 'share.raised'").fetchone()[0] == 1
        assert {tuple(r) for r in conn.execute("SELECT kind, target_id FROM kick_outbox")} == {
            ("user_root", f"{case.member_id}:{root}") for root in (NESTED, DEEP)
        }
    assert case.app.share_service.my_invitations(case.member_id) == []
    assert [(e.kind, e.root_id) for e in case.app.account_feed.page(case.member_id, 0).events] == [
        ("root.updated", NESTED), ("root.updated", DEEP),
    ]


def test_changing_stronger_direct_grant_uses_role_changed_audit(nesting_case):
    case = nesting_case
    make_share(case.app.database, ROOT, case.member_id, "viewer")
    make_share(case.app.database, NESTED, case.member_id, "manager")

    response = case.client.put(
        f"/v2/vaults/{NESTED}/people/{case.member_id}",
        headers=case.owner_headers,
        json={"role": "editor"},
    )

    assert response.status_code == 200
    assert response.json()["role"] == "editor"
    assert response.json()["inherited"] is False
    with case.app.database.connect() as conn:
        grant = conn.execute(
            "SELECT role FROM vault_shares WHERE vault_id = ? AND user_id = ? AND status = 'active'",
            (NESTED, case.member_id),
        ).fetchone()
        actions = [row[0] for row in conn.execute(
            "SELECT action FROM audit_events WHERE action LIKE 'share.%' ORDER BY seq"
        )]
    assert grant["role"] == "editor"
    assert actions == ["share.role_changed"]


@pytest.mark.parametrize("role", ["viewer", "editor", "manager", "owner"])
@pytest.mark.parametrize("action", ["people", "invite", "set_role", "remove"])
def test_parent_role_controls_nested_sharing_actions(access_case, role, action):
    case = access_case
    actor = OWNER if role == "owner" else MEMBER
    if role != "owner":
        make_share(case.db, ROOT, actor, role)
    make_share(case.db, NESTED, DIRECT, "viewer")

    def invoke():
        if action == "people":
            return case.shares.people(actor, NESTED)
        args = {"invite": ("new@example.com", "viewer"), "set_role": (DIRECT, "editor"), "remove": (DIRECT,)}[action]
        return getattr(case.shares, action)(actor, SESSION, NESTED, *args)

    if action == "people" or role == "owner" or (role == "manager" and action == "remove"):
        result = invoke()
        if action == "people":
            assert {p.user_id for p in result.people} == {OWNER, DIRECT, actor}
            assert all((p.email is not None) == (role in {"owner", "manager"}) for p in result.people)
        else:
            with case.db.connect() as conn:
                expected = {"invite": "share.invited", "set_role": "share.role_changed", "remove": "share.removed"}[action]
                assert conn.execute("SELECT action FROM audit_events ORDER BY seq DESC LIMIT 1").fetchone()[0] == expected
    else:
        with pytest.raises(NotVisible):
            invoke()
        assert case.kicks() == []


@pytest.mark.parametrize("direct_role", ["viewer", "manager"])
def test_removing_direct_grant_falls_back_to_inheritance(access_case, direct_role):
    case = access_case
    make_share(case.db, ROOT, MEMBER, "editor")
    make_share(case.db, NESTED, MEMBER, direct_role)
    case.shares.remove(OWNER, SESSION, NESTED, MEMBER)
    changed = [NESTED, DEEP] if direct_role == "manager" else []
    assert case.events() == [("root.updated", root) for root in changed]
    assert case.kicks() == [("user_root", f"{MEMBER}:{root}") for root in changed]
    member, = [p for p in case.shares.people(OWNER, NESTED).people if p.user_id == MEMBER]
    assert member.role == "editor" and member.inherited is True
